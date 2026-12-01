import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const workspace = await mkdtemp(join(tmpdir(), 'devbox-package-smoke-'))

async function run(command, args, { cwd = projectRoot, env, expectedCode = 0 } = {}) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => {
    stdout += chunk
  })
  child.stderr.on('data', chunk => {
    stderr += chunk
  })
  const [code] = await once(child, 'close')

  assert.equal(code, expectedCode, `${command} ${args.join(' ')} exited with ${code}\n${stderr}`)
  return { stdout, stderr }
}

try {
  const packageDirectory = join(workspace, 'package')
  const prefix = join(workspace, 'prefix')

  await mkdir(packageDirectory)
  await run('pnpm', ['pack', '--pack-destination', packageDirectory])

  const archive = (await readdir(packageDirectory)).find(entry => entry.endsWith('.tgz'))
  assert.notEqual(archive, undefined, 'pnpm pack did not produce an archive')
  await run('npm', ['install', '--global', '--prefix', prefix, join(packageDirectory, archive)])

  const cli = join(prefix, 'bin', 'devbox')
  const help = (await run(cli, ['--help'])).stdout
  assert.deepEqual(
    [...help.matchAll(/^  ([a-z]+)\s{2,}/gm)].map(match => match[1]),
    ['init', 'config', 'build', 'rm', 'up', 'down', 'stop', 'sh'],
  )
  assert.doesNotMatch((await run(cli, ['config', '--help'])).stdout, /--global/)
  assert.match((await run(cli, ['restart'], { expectedCode: 2 })).stderr, /Unused args: `restart`/)
  assert.match(
    (await run(cli, ['exec', 'bash'], { expectedCode: 2 })).stderr,
    /Unused args: `exec`, `bash`/,
  )
  assert.match((await run(cli, ['logs'], { expectedCode: 2 })).stderr, /Unused args: `logs`/)

  const shellHelp = (await run(cli, ['sh', '--help'])).stdout
  assert.match(shellHelp, /Usage:\n  \$ devbox sh/)
} finally {
  await rm(workspace, { recursive: true, force: true })
}

console.log('Package smoke passed: packed, installed, and verified CLI.')
console.log('Docker verification not run. Use verify-devbox with an exclusive disposable daemon.')
