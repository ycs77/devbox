import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureSharedAgentVolumes } from '../../src/agent/volumes.js'
import { runHostCommand } from '../../src/host.js'

vi.mock('../../src/host.js', () => ({
  runHostCommand: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(runHostCommand).mockReset().mockResolvedValue(undefined)
})

describe('ensureSharedAgentVolumes', () => {
  it('creates external volumes by their Compose names, not Agent catalog entries', async () => {
    const run = vi.mocked(runHostCommand)

    const result = await ensureSharedAgentVolumes(
      `volumes:
  claude:
    name: devbox-claude
    external: true
  duplicate:
    name: devbox-claude
    external: true
  devbox-omp:
    external: true
  internal:
    name: devbox-codex
  anonymous: null
`,
    )
    expect(result).toEqual({ ok: true, value: undefined })

    expect(run).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenCalledWith('docker', [
      'volume',
      'create',
      '--driver',
      'local',
      'devbox-claude',
    ])
    expect(run).toHaveBeenCalledWith('docker', [
      'volume',
      'create',
      '--driver',
      'local',
      'devbox-omp',
    ])
  })

  it('does not invoke Docker when Compose has no external volumes', async () => {
    const run = vi.mocked(runHostCommand)

    await ensureSharedAgentVolumes('services: {}')

    expect(run).not.toHaveBeenCalled()
  })

  it.each([
    'volumes: [',
    'volumes: []',
    'volumes: { agent: { external: true, name: 42 } }',
    'volumes: { valid: { external: true }, invalid: { external: true, name: "" } }',
  ])('rejects unreadable external volumes without provisioning anything: %s', async source => {
    const run = vi.mocked(runHostCommand)

    const result = await ensureSharedAgentVolumes(source)

    expect(result).toMatchObject({ ok: false, error: { code: 'invalid-project-compose' } })
    expect(run).not.toHaveBeenCalled()
  })
})
