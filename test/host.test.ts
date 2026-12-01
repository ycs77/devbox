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
    [1, 'Docker'],
    [2, 'Docker Compose'],
  ] as const)(
    'reports missing prerequisite %s without forwarding output',
    async (failureAt, name) => {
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
  it.each([0, 17])('inherits stdio and preserves exit status %s', async code => {
    const child = new ChildProcess()
    vi.mocked(spawn).mockReturnValue(child)
    const command = runDirectHostCommand('docker', ['compose', 'down'])
    const outcome =
      code === 0
        ? expect(command).resolves.toBeUndefined()
        : expect(command).rejects.toMatchObject({
            name: 'HostCommandError',
            exitCode: 17,
            message: 'docker compose down exited with status 17.',
          })
    child.emit('close', code)
    await outcome
    expect(spawn).toHaveBeenCalledWith('docker', ['compose', 'down'], { stdio: 'inherit' })
    if (code !== 0) {
      await expect(command).rejects.toBeInstanceOf(HostCommandError)
    }
  })
})
