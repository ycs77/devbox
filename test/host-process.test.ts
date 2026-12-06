import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runDirectHostCommand, runHostCommand, validateSupportedHost } from '../src/host.js'
import { InterruptedError, success } from '../src/result.js'
import { withStateLocks } from '../src/state-lock/index.js'
import { runDockerBuild } from '../src/workspace/docker-build.js'

const directories: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devbox-interrupt-'))
  directories.push(directory)
  return directory
}

it.each([
  ['buffered', runHostCommand],
  ['direct', runDirectHostCommand],
] as const)('%s does not launch a pre-cancelled command', async (_name, run) => {
  const directory = await fixture()
  const marker = join(directory, 'started')
  await expect(
    run(
      process.execPath,
      ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`],
      AbortSignal.abort(),
    ),
  ).rejects.toBeInstanceOf(InterruptedError)
  await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['buffered', 'direct', 'build', 'host-check'] as const)(
  '%s waits for actual close, retains locks, and rejects cancellation even after exit zero',
  async mode => {
    const directory = await fixture()
    const ready = join(directory, 'ready')
    const interrupted = join(directory, 'interrupted')
    const release = join(directory, 'release')
    const executable = join(directory, 'docker')
    await writeFile(
      executable,
      `#!${process.execPath}
const fs = require('node:fs')
process.on('SIGINT', () => fs.writeFileSync(${JSON.stringify(interrupted)}, 'SIGINT'))
const watcher = fs.watch(${JSON.stringify(directory)}, () => {
  if (fs.existsSync(${JSON.stringify(release)})) watcher.close()
})
fs.writeFileSync(${JSON.stringify(ready)}, 'ready')
`,
    )
    await chmod(executable, 0o755)
    vi.stubEnv('PATH', `${directory}:${process.env.PATH}`)
    const controller = new AbortController()
    const devboxHome = join(directory, 'home')
    let settled = false
    const running = withStateLocks({ devboxHome, global: true, projectRoots: [] }, async () => {
      if (mode === 'build') {
        return runDockerBuild(
          {
            context: directory,
            image: 'test',
            noCache: false,
            buildArgs: { USER_ID: '1000', GROUP_ID: '1000' },
          },
          controller.signal,
        )
      }
      if (mode === 'host-check') return validateSupportedHost(controller.signal)
      await (mode === 'buffered' ? runHostCommand : runDirectHostCommand)(
        executable,
        [],
        controller.signal,
      )
      return success(undefined)
    })
    const outcome = running
      .then(
        value => value,
        error => error,
      )
      .finally(() => {
        settled = true
      })
    try {
      await vi.waitFor(async () => expect(await readFile(ready, 'utf8')).toBe('ready'))
      controller.abort()
      // The fallback release in finally also makes a missing signal fail without leaking a child.
      await vi.waitFor(async () => expect(await readFile(interrupted, 'utf8')).toBe('SIGINT'))
      expect(settled).toBe(false)
      expect(
        await withStateLocks({ devboxHome, global: true, projectRoots: [] }, async () =>
          success(undefined),
        ),
      ).toMatchObject({ ok: false, error: { code: 'command-lock-busy' } })
    } finally {
      await writeFile(release, 'release')
      await outcome
    }
    expect(await outcome).toBeInstanceOf(InterruptedError)
    expect(
      await withStateLocks({ devboxHome, global: true, projectRoots: [] }, async () =>
        success(undefined),
      ),
    ).toEqual(success(undefined))
  },
)

it('does not launch a pre-cancelled build', async () => {
  const directory = await fixture()
  const executable = join(directory, 'docker')
  const marker = join(directory, 'started')
  await writeFile(
    executable,
    `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(marker)}, '')`,
  )
  await chmod(executable, 0o755)
  vi.stubEnv('PATH', directory)
  await expect(
    runDockerBuild(
      {
        context: directory,
        image: 'test',
        noCache: false,
        buildArgs: { USER_ID: '1000', GROUP_ID: '1000' },
      },
      AbortSignal.abort(),
    ),
  ).rejects.toBeInstanceOf(InterruptedError)
  await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('keeps the buffered command lock until inherited output closes after the child exits', async () => {
  const directory = await fixture()
  const ready = join(directory, 'ready')
  const descendantReady = join(directory, 'descendant-ready')
  const release = join(directory, 'release')
  const descendant = `
const fs = require('node:fs')
const watcher = fs.watch(${JSON.stringify(directory)}, () => {
  if (fs.existsSync(${JSON.stringify(release)})) watcher.close()
})
fs.writeFileSync(${JSON.stringify(descendantReady)}, 'ready')
`
  const controller = new AbortController()
  let settled = false
  const running = withStateLocks(
    { devboxHome: directory, global: true, projectRoots: [] },
    async () => {
      await runHostCommand(
        process.execPath,
        [
          '-e',
          `
const fs = require('node:fs')
process.on('SIGINT', () => {
  require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'inherit' })
  process.exit(0)
})
const watcher = fs.watch(${JSON.stringify(directory)}, () => {
  if (fs.existsSync(${JSON.stringify(release)})) watcher.close()
})
fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid))
`,
        ],
        controller.signal,
      )
      return success(undefined)
    },
  )
  const outcome = running
    .then(
      value => value,
      error => error,
    )
    .finally(() => {
      settled = true
    })
  try {
    let pid = 0
    await vi.waitFor(async () => {
      pid = Number(await readFile(ready, 'utf8'))
      expect(pid).toBeGreaterThan(0)
    })
    controller.abort()
    await vi.waitFor(async () => expect(await readFile(descendantReady, 'utf8')).toBe('ready'))
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
    expect(settled).toBe(false)
    expect(
      await withStateLocks({ devboxHome: directory, global: true, projectRoots: [] }, async () =>
        success(undefined),
      ),
    ).toMatchObject({ ok: false, error: { code: 'command-lock-busy' } })
  } finally {
    await writeFile(release, 'release')
    await outcome
  }
  expect(await outcome).toBeInstanceOf(InterruptedError)
})
