import type * as Host from '../src/host.js'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { confirm, editLocal } from '../src/configuration/prompter.js'
import { validateSupportedHost } from '../src/host.js'
import { initializeProject } from '../src/project/index.js'
import { success } from '../src/result.js'
import { buildWorkspace } from '../src/workspace/build.js'
import { runDockerBuild } from '../src/workspace/docker-build.js'

vi.mock('../src/configuration/prompter.js', () => ({
  confirm: vi.fn(),
  editLocal: vi.fn(),
}))

vi.mock('../src/host.js', async importOriginal => ({
  ...(await importOriginal<typeof Host>()),
  validateSupportedHost: vi.fn(),
}))

vi.mock('../src/workspace/docker-build.js', () => ({
  runDockerBuild: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(confirm).mockReset().mockResolvedValue(true)
  vi.mocked(editLocal)
    .mockReset()
    .mockImplementation(async configuration => configuration)
  vi.mocked(validateSupportedHost).mockReset().mockResolvedValue(success(undefined))
  vi.mocked(runDockerBuild).mockReset().mockResolvedValue(success(undefined))
})

const fixtureDirectory = fileURLToPath(new URL('./fixtures/generated/', import.meta.url))

const temporaryDirectories: string[] = []

async function fixture(name: string): Promise<string> {
  return readFile(join(fixtureDirectory, name), 'utf8')
}

async function prepareAllFeaturesGlobalConfiguration(devboxHome: string): Promise<void> {
  await mkdir(devboxHome, { recursive: true })
  await writeFile(
    join(devboxHome, 'config.yaml'),
    [
      'version: 1',
      'node: [22, 24]',
      'agent: [claude-code, codex, agy, omp]',
      'agent_notifications: true',
      '',
    ].join('\n'),
  )
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(directory => rm(directory, { recursive: true, force: true })),
  )
})

describe('generated Workspace and Sandbox artifacts', () => {
  it('preserves complete all-features Workspace artifacts', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), 'devbox-generated-artifacts-test-'))
    temporaryDirectories.push(sandbox)
    const devboxHome = join(sandbox, '.devbox')
    await prepareAllFeaturesGlobalConfiguration(devboxHome)

    let dockerfile = ''
    let entrypoint = ''
    vi.mocked(runDockerBuild).mockImplementationOnce(async invocation => {
      dockerfile = await readFile(join(invocation.context, 'Dockerfile'), 'utf8')
      entrypoint = await readFile(join(invocation.context, 'entrypoint.sh'), 'utf8')
      return success(undefined)
    })
    const workspace = await buildWorkspace({ devboxHome })

    expect(workspace).toMatchObject({ ok: true })
    expect(dockerfile).toBe(await fixture('workspace-all-features.Dockerfile'))
    expect(entrypoint).toBe(await fixture('workspace-all-features.entrypoint.sh'))
  })

  it('preserves the complete all-features Sandbox Compose artifact', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), 'devbox-generated-artifacts-test-'))
    temporaryDirectories.push(sandbox)
    const devboxHome = join(sandbox, '.devbox')
    const projectRoot = join(sandbox, 'project')
    await mkdir(projectRoot)
    await prepareAllFeaturesGlobalConfiguration(devboxHome)

    vi.mocked(editLocal).mockResolvedValueOnce({
      version: 1,
      node: '24',
      ports: ['3000:3000', 'APP_PORT:5173:5173'],
    })
    const project = await initializeProject({ root: projectRoot, devboxHome })

    expect(project).toMatchObject({ ok: true, value: { created: true } })
    if (!project.ok) {
      throw new Error(project.error.observed)
    }
    const compose = await readFile(join(project.value.stateDirectory, 'compose.yaml'), 'utf8')
    expect(compose.split(sandbox).join('__SANDBOX__')).toBe(
      await fixture('project-all-features.compose.yaml'),
    )
  })
})
