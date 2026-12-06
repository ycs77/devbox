import type * as ChildProcesses from 'node:child_process'
import { ChildProcess, spawn } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { runDockerBuild } from '../../src/workspace/docker-build.js'

vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof ChildProcesses>()),
  spawn: vi.fn(),
}))

afterEach(() => {
  vi.mocked(spawn).mockReset()
})

it('returns an actionable failure when Docker cannot be started', async () => {
  const child = new ChildProcess()
  vi.mocked(spawn).mockReturnValue(child)
  const result = runDockerBuild({
    context: '/build-context',
    image: 'devbox-workspace:latest',
    noCache: false,
    buildArgs: { USER_ID: '1000', GROUP_ID: '1000' },
  })
  const outcome = expect(result).resolves.toMatchObject({
    ok: false,
    error: {
      code: 'docker-build-failed',
      observed: expect.stringContaining('ENOENT'),
      nextAction: expect.stringContaining('Docker'),
    },
  })
  child.emit('error', Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }))
  child.emit('close', -2)
  await outcome
})
