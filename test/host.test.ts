import type * as ChildProcesses from 'node:child_process'
import { ChildProcess, execFile, spawn } from 'node:child_process'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runDirectHostCommand, HostCommandError, validateSupportedHost } from '../src/host.js'

const processes = vi.hoisted(() => ({
  execFile:
    vi.fn<
      (
        file: string,
        args: readonly string[],
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => void
    >(),
  spawn: vi.fn(),
}))

vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof ChildProcesses>()),
  ...processes,
}))

beforeEach(() => {
  processes.execFile.mockReset().mockImplementation((_file, _args, callback) => {
    callback(null, '', '')
  })
  vi.mocked(spawn).mockReset()
})

describe('validateSupportedHost', () => {
  it.each([
    ['Docker', 1],
    ['Docker Compose', 2],
  ] as const)(
    'reports missing prerequisite %s without forwarding output',
    async (name, failureAt) => {
      let calls = 0
      processes.execFile.mockImplementation((_file, _args, callback) => {
        callback(++calls === failureAt ? new Error('not found') : null, '', '')
      })

      expect(await validateSupportedHost()).toMatchObject({
        ok: false,
        error: { code: 'missing-host-prerequisite', observed: `${name} is unavailable.` },
      })
      expect(vi.mocked(execFile).mock.calls.map(([file, args]) => [file, args])).toEqual(
        failureAt === 1
          ? [['docker', ['--version']]]
          : [
              ['docker', ['--version']],
              ['docker', ['compose', 'version']],
            ],
      )
    },
  )

  it('accepts a host with Docker and Compose available', async () => {
    expect(await validateSupportedHost()).toEqual({ ok: true, value: undefined })
    expect(vi.mocked(execFile).mock.calls.map(([file, args]) => [file, args])).toEqual([
      ['docker', ['--version']],
      ['docker', ['compose', 'version']],
    ])
  })
})

describe('direct host commands', () => {
  it('resolves on exit zero with inherited stdio', async () => {
    const child = new ChildProcess()
    vi.mocked(spawn).mockReturnValue(child)
    const command = runDirectHostCommand('docker', ['compose', 'down'])
    child.emit('close', 0)

    await expect(command).resolves.toBeUndefined()
    expect(spawn).toHaveBeenCalledWith('docker', ['compose', 'down'], { stdio: 'inherit' })
  })

  it('rejects a nonzero exit with HostCommandError and its original exit code', async () => {
    const child = new ChildProcess()
    vi.mocked(spawn).mockReturnValue(child)
    const command = runDirectHostCommand('docker', ['compose', 'down'])
    child.emit('close', 17)

    await expect(command).rejects.toBeInstanceOf(HostCommandError)
    await expect(command).rejects.toMatchObject({
      exitCode: 17,
      message: 'docker compose down exited with status 17.',
    })
    expect(spawn).toHaveBeenCalledWith('docker', ['compose', 'down'], { stdio: 'inherit' })
  })
})
