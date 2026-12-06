import type * as Host from '../../src/host.js'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { confirm, editGlobal, editLocal } from '../../src/configuration/prompter.js'
import {
  HostCommandError,
  runHostCommand,
  runDirectHostCommand,
  validateSupportedHost,
} from '../../src/host.js'
import { initializeProject, runSandboxLifecycle, runSandboxShell } from '../../src/project/index.js'
import { InterruptedError, success } from '../../src/result.js'
import { withStateLocks } from '../../src/state-lock/index.js'

vi.mock('../../src/configuration/prompter.js', () => ({
  confirm: vi.fn(),
  editGlobal: vi.fn(),
  editLocal: vi.fn(),
}))

vi.mock('../../src/host.js', async importOriginal => ({
  ...(await importOriginal<typeof Host>()),
  validateSupportedHost: vi.fn(),
  runHostCommand: vi.fn(),
  runDirectHostCommand: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(confirm).mockReset().mockResolvedValue(true)
  vi.mocked(editGlobal)
    .mockReset()
    .mockImplementation(async configuration => configuration)
  vi.mocked(editLocal)
    .mockReset()
    .mockImplementation(async configuration => configuration)
  vi.mocked(validateSupportedHost).mockReset().mockResolvedValue(success(undefined))
  vi.mocked(runHostCommand).mockReset().mockResolvedValue(undefined)
  vi.mocked(runDirectHostCommand).mockReset().mockResolvedValue(undefined)
})

const temporaryDirectories: string[] = []

function deferred(): {
  readonly promise: Promise<void>
  readonly resolve: () => void
} {
  let resolve!: () => void
  const promise = new Promise<void>(completion => {
    resolve = completion
  })
  return { promise, resolve }
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devbox-lifecycle-test-'))
  temporaryDirectories.push(directory)
  return directory
}

async function createProjectState(
  root: string,
  devboxHome: string,
): Promise<{ readonly stateDirectory: string }> {
  vi.mocked(editGlobal).mockResolvedValueOnce({
    version: 1,
    node: ['24'],
    agent: ['claude-code'],
    agent_notifications: true,
  })
  vi.mocked(editLocal).mockResolvedValueOnce({ version: 1, node: '24', ports: [] })
  const result = await initializeProject({ root, devboxHome })
  expect(result).toMatchObject({ ok: true, value: { root, created: true } })
  if (!result.ok) {
    throw new Error(result.error.observed)
  }
  return { stateDirectory: result.value.stateDirectory }
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(directory => rm(directory, { recursive: true, force: true })),
  )
})

describe('Sandbox shell sessions', () => {
  it('allows concurrent shell sessions for one Sandbox', async () => {
    const sandbox = await temporaryDirectory()
    const root = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(root)
    const { stateDirectory } = await createProjectState(root, devboxHome)
    const composePath = join(stateDirectory, 'compose.yaml')

    const firstEntered = deferred()
    const releaseFirst = deferred()
    const invocations: { readonly file: string; readonly args: readonly string[] }[] = []
    vi.mocked(runDirectHostCommand).mockImplementation(async (file, args) => {
      invocations.push({ file, args })
      if (invocations.length === 1) {
        firstEntered.resolve()
        await releaseFirst.promise
      }
    })

    const first = runSandboxShell({ root, devboxHome })
    await firstEntered.promise
    const second = await runSandboxShell({ root, devboxHome })

    expect(second).toEqual(success(undefined))
    releaseFirst.resolve()
    await expect(first).resolves.toEqual(success(undefined))
    expect(invocations).toEqual([
      {
        file: 'docker',
        args: ['compose', '--file', composePath, 'exec', '--user', 'devbox', 'devbox', 'bash'],
      },
      {
        file: 'docker',
        args: ['compose', '--file', composePath, 'exec', '--user', 'devbox', 'devbox', 'bash'],
      },
    ])
    expect(runHostCommand).not.toHaveBeenCalled()
  })

  it('starts a shell session while a Project command marker is occupied', async () => {
    const sandbox = await temporaryDirectory()
    const root = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(root)
    await createProjectState(root, devboxHome)

    const markerEntered = deferred()
    const releaseMarker = deferred()
    const marker = withStateLocks({ devboxHome, global: false, projectRoots: [root] }, async () => {
      markerEntered.resolve()
      await releaseMarker.promise
      return success(undefined)
    })
    await markerEntered.promise

    const result = await runSandboxShell({
      root,
      devboxHome,
    })

    expect(result).toEqual(success(undefined))
    releaseMarker.resolve()
    await expect(marker).resolves.toEqual(success(undefined))
  })
})

describe('Sandbox lifecycle commands', () => {
  it('does not provision remaining volumes or start Compose after cancellation', async () => {
    const sandbox = await temporaryDirectory()
    const root = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'home')
    await mkdir(root)
    const { stateDirectory } = await createProjectState(root, devboxHome)
    const composePath = join(stateDirectory, 'compose.yaml')
    await writeFile(
      composePath,
      'volumes:\n  first:\n    external: true\n  second:\n    external: true\n',
    )
    const controller = new AbortController()
    vi.mocked(runHostCommand).mockImplementationOnce(async () => {
      controller.abort()
    })
    await expect(
      runSandboxLifecycle('up', { root, devboxHome, signal: controller.signal }),
    ).rejects.toBeInstanceOf(InterruptedError)
    expect(vi.mocked(runHostCommand).mock.calls.map(([, args]) => args)).toEqual([
      ['volume', 'create', '--driver', 'local', 'first'],
    ])
    expect(runDirectHostCommand).not.toHaveBeenCalled()
    expect(await runSandboxLifecycle('down', { root, devboxHome })).toEqual(success(undefined))
  })

  it('provisions retained Compose volumes even after Global Agents change manually', async () => {
    const sandbox = await temporaryDirectory()
    const root = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(root)
    const { stateDirectory } = await createProjectState(root, devboxHome)
    const composePath = join(stateDirectory, 'compose.yaml')
    const retainedCompose = `${await readFile(composePath, 'utf8')}# retained lifecycle definition\n`
    await writeFile(composePath, retainedCompose)
    await writeFile(
      join(devboxHome, 'config.yaml'),
      'version: 1\nnode: ["24"]\nagent: [codex]\nagent_notifications: false\n',
    )
    await writeFile(join(stateDirectory, 'config.yaml'), 'invalid Local YAML: [')
    const invocations: { readonly file: string; readonly args: readonly string[] }[] = []
    vi.mocked(runHostCommand).mockImplementation(async (file, args) => {
      invocations.push({ file, args })
    })
    vi.mocked(runDirectHostCommand).mockImplementation(async (file, args) => {
      invocations.push({ file, args })
    })

    const result = await runSandboxLifecycle('up', {
      root,
      devboxHome,
    })

    expect(result).toEqual(success(undefined))
    await expect(readFile(composePath, 'utf8')).resolves.toBe(retainedCompose)
    expect(invocations).toEqual([
      { file: 'docker', args: ['volume', 'create', '--driver', 'local', 'devbox-claude'] },
      { file: 'docker', args: ['compose', '--file', composePath, 'up', '-d'] },
    ])
  })

  it('does not start Compose after volume creation fails and releases the Project lock', async () => {
    const sandbox = await temporaryDirectory()
    const root = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(root)
    const { stateDirectory } = await createProjectState(root, devboxHome)
    const composePath = join(stateDirectory, 'compose.yaml')
    const retainedCompose = await readFile(composePath, 'utf8')
    const failed = new HostCommandError('docker', ['volume', 'create'], 17)
    vi.mocked(runHostCommand).mockRejectedValueOnce(failed)

    await expect(runSandboxLifecycle('up', { root, devboxHome })).rejects.toBe(failed)
    expect(runDirectHostCommand).not.toHaveBeenCalled()
    expect(await readFile(composePath, 'utf8')).toBe(retainedCompose)
    expect(await runSandboxLifecycle('up', { root, devboxHome })).toEqual(success(undefined))
  })

  it.each(['missing', 'invalid'] as const)(
    'fails before invoking Docker when the retained Compose definition is %s',
    async state => {
      const sandbox = await temporaryDirectory()
      const root = join(sandbox, 'project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await mkdir(root)
      const { stateDirectory } = await createProjectState(root, devboxHome)
      const composePath = join(stateDirectory, 'compose.yaml')
      if (state === 'missing') {
        await rm(composePath)
      } else {
        await writeFile(composePath, 'volumes: [')
      }

      const result = await runSandboxLifecycle('up', {
        root,
        devboxHome,
      })

      expect(result).toMatchObject({
        ok: false,
        error: {
          code: state === 'missing' ? 'missing-project-compose' : 'invalid-project-compose',
          nextAction: expect.stringContaining('devbox config'),
        },
      })
      expect(runHostCommand).not.toHaveBeenCalled()
      expect(runDirectHostCommand).not.toHaveBeenCalled()
    },
  )

  it('returns Docker’s missing image failure without starting a Workspace build', async () => {
    const sandbox = await temporaryDirectory()
    const root = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(root)
    const { stateDirectory } = await createProjectState(root, devboxHome)
    const composePath = join(stateDirectory, 'compose.yaml')
    const missingImage = new Error('pull access denied for devbox-workspace')
    const invocations: { readonly file: string; readonly args: readonly string[] }[] = []
    vi.mocked(runHostCommand).mockImplementation(async (file, args) => {
      invocations.push({ file, args })
    })
    vi.mocked(runDirectHostCommand).mockImplementation(async (file, args) => {
      invocations.push({ file, args })
      throw missingImage
    })

    await expect(
      runSandboxLifecycle('up', {
        root,
        devboxHome,
      }),
    ).rejects.toBe(missingImage)
    expect(invocations).toEqual([
      { file: 'docker', args: ['volume', 'create', '--driver', 'local', 'devbox-claude'] },
      { file: 'docker', args: ['compose', '--file', composePath, 'up', '-d'] },
    ])
  })

  it.each([
    ['down', ['down']],
    ['stop', ['stop']],
  ] as const)(
    '%s uses retained Compose without provisioning volumes',
    async (command, operation) => {
      const sandbox = await temporaryDirectory()
      const root = join(sandbox, 'project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await mkdir(root)
      const { stateDirectory } = await createProjectState(root, devboxHome)
      const composePath = join(stateDirectory, 'compose.yaml')
      const retainedCompose = `${await readFile(composePath, 'utf8')}# retained lifecycle definition\n`
      await writeFile(composePath, retainedCompose)

      const result = await runSandboxLifecycle(command, {
        root,
        devboxHome,
      })

      expect(result).toEqual(success(undefined))
      await expect(readFile(composePath, 'utf8')).resolves.toBe(retainedCompose)
      expect(runHostCommand).not.toHaveBeenCalled()
      expect(
        vi.mocked(runDirectHostCommand).mock.calls.map(([file, args]) => [file, args]),
      ).toEqual([['docker', ['compose', '--file', composePath, ...operation]]])
    },
  )

  it.each(['up', 'down', 'stop'] as const)(
    '%s refuses a busy Project without invoking Docker',
    async command => {
      const sandbox = await temporaryDirectory()
      const root = join(sandbox, 'project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await mkdir(root)
      await createProjectState(root, devboxHome)

      const held = await withStateLocks(
        { devboxHome, global: false, projectRoots: [root] },
        async () => {
          expect(await runSandboxLifecycle(command, { root, devboxHome })).toMatchObject({
            ok: false,
            error: { code: 'command-lock-busy' },
          })
          expect(runHostCommand).not.toHaveBeenCalled()
          expect(runDirectHostCommand).not.toHaveBeenCalled()
          return success(undefined)
        },
      )
      expect(held).toEqual(success(undefined))
    },
  )

  it.each(['up', 'down', 'stop'] as const)(
    '%s releases its Project lock after Compose fails',
    async command => {
      const sandbox = await temporaryDirectory()
      const root = join(sandbox, 'project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await mkdir(root)
      await createProjectState(root, devboxHome)
      const failed = new HostCommandError('docker', ['compose', command], 23)
      vi.mocked(runDirectHostCommand).mockRejectedValueOnce(failed)

      await expect(runSandboxLifecycle(command, { root, devboxHome })).rejects.toBe(failed)
      expect(await runSandboxLifecycle(command, { root, devboxHome })).toEqual(success(undefined))
    },
  )
})
