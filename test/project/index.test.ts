import type { ConfirmationDetails } from '../../src/configuration/prompter.js'
import type * as Host from '../../src/host.js'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import {
  confirm,
  editGlobal,
  editLocal,
  selectNodeReplacement,
} from '../../src/configuration/prompter.js'
import { runDirectHostCommand, runHostCommand, validateSupportedHost } from '../../src/host.js'
import {
  configureGlobal,
  configureLocalProject,
  initializeProject,
  removeProject,
} from '../../src/project/index.js'
import { projectStateDirectory, sandboxIdentity } from '../../src/project/registry.js'
import { InterruptedError, success } from '../../src/result.js'
import { withStateLocks } from '../../src/state-lock/index.js'

vi.mock('../../src/configuration/prompter.js', () => ({
  confirm: vi.fn(),
  editGlobal: vi.fn(),
  editLocal: vi.fn(),
  selectNodeReplacement: vi.fn(),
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
  vi.mocked(selectNodeReplacement)
    .mockReset()
    .mockImplementation(async (configuration, globalConfiguration) => ({
      ...configuration,
      node: globalConfiguration.node.includes(configuration.node ?? '')
        ? configuration.node
        : (globalConfiguration.node[0] ?? null),
    }))
  vi.mocked(validateSupportedHost).mockReset().mockResolvedValue(success(undefined))
  vi.mocked(runHostCommand).mockReset().mockResolvedValue(undefined)
  vi.mocked(runDirectHostCommand).mockReset().mockResolvedValue(undefined)
})

const temporaryDirectories: string[] = []

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'devbox-project-test-'))
  temporaryDirectories.push(directory)
  return directory
}

function deferred(): {
  readonly promise: Promise<void>
  readonly resolve: () => void
} {
  let resolve!: () => void
  const promise = new Promise<void>(resolvePromise => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

async function createProjectState(
  root: string,
  devboxHome: string,
): Promise<{ readonly root: string; readonly stateDirectory: string }> {
  const result = await initializeProject({ root, devboxHome })
  expect(result).toMatchObject({ ok: true, value: { root, created: true } })
  if (!result.ok) {
    throw new Error(result.error.observed)
  }
  return { root, stateDirectory: result.value.stateDirectory }
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(directory => rm(directory, { recursive: true, force: true })),
  )
})

describe('initializeProject', () => {
  it('does not publish when cancellation arrives with confirmation', async () => {
    const sandbox = await temporaryDirectory()
    const root = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'home')
    await mkdir(root)
    const controller = new AbortController()
    vi.mocked(confirm).mockImplementationOnce(async () => {
      controller.abort()
      return true
    })
    await expect(
      initializeProject({ root, devboxHome, signal: controller.signal }),
    ).rejects.toBeInstanceOf(InterruptedError)
    await expect(stat(devboxHome)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not write Global, Local, registry, or Claude state before confirmation', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)

    let confirmationMessage: string | undefined
    vi.mocked(confirm).mockImplementation(async message => {
      confirmationMessage = message
      return false
    })
    vi.mocked(editGlobal).mockResolvedValueOnce({
      version: 1,
      node: ['24'],
      agent: ['claude-code'],
      agent_notifications: true,
    })
    const result = await initializeProject({ root: projectRoot, devboxHome })

    expect(result).toMatchObject({
      ok: true,
      value: { root: projectRoot, created: false, confirmed: false },
    })
    expect(confirmationMessage).toBe('Save configuration?')
    await expect(stat(devboxHome)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not write Claude state when confirmation is cancelled', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)

    vi.mocked(confirm).mockImplementation(async () => {
      throw new InterruptedError()
    })
    vi.mocked(editGlobal).mockResolvedValueOnce({
      version: 1,
      node: ['24'],
      agent: ['claude-code'],
      agent_notifications: true,
    })
    await expect(initializeProject({ root: projectRoot, devboxHome })).rejects.toBeInstanceOf(
      InterruptedError,
    )
    await expect(stat(devboxHome)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fails immediately when the required Global marker is occupied', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    const entered = deferred()
    const release = deferred()
    const running = withStateLocks({ devboxHome, global: true, projectRoots: [] }, async () => {
      entered.resolve()
      await release.promise
      return success(undefined)
    })
    await entered.promise

    try {
      const result = await initializeProject({ root: projectRoot, devboxHome })

      expect(result).toMatchObject({
        ok: false,
        error: {
          kind: 'operational',
          code: 'command-lock-busy',
          observed: expect.stringContaining('Global'),
          nextAction: expect.stringContaining('no Devbox process'),
        },
      })
    } finally {
      release.resolve()
      await running
    }
  })

  it('commits Global, Local, and registry state for the exact current directory', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'non-git', 'nested directory')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot, { recursive: true })

    const result = await createProjectState(projectRoot, devboxHome)
    const registry = parse(await readFile(join(devboxHome, 'projects.yaml'), 'utf8')) as {
      projects: Record<string, { identity: string; name: string }>
    }

    expect(registry.projects).toEqual({
      [projectRoot]: {
        identity: basename(result.stateDirectory),
        name: 'nested-directory',
      },
    })
    expect(parse(await readFile(join(devboxHome, 'config.yaml'), 'utf8'))).toMatchObject({
      version: 1,
      node: ['24'],
      agent: [],
      agent_notifications: true,
    })
    expect(parse(await readFile(join(result.stateDirectory, 'config.yaml'), 'utf8'))).toMatchObject(
      {
        version: 1,
        node: '24',
        ports: ['APP_PORT:5173:5173'],
      },
    )
  })

  it('reports whether initialization created Global configuration', async () => {
    const sandbox = await temporaryDirectory()
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    const firstProjectRoot = join(sandbox, 'first-project')
    const secondProjectRoot = join(sandbox, 'second-project')
    await Promise.all([mkdir(firstProjectRoot), mkdir(secondProjectRoot)])

    const initial = await initializeProject({ root: firstProjectRoot, devboxHome })
    const localOnly = await initializeProject({ root: secondProjectRoot, devboxHome })

    expect(initial).toMatchObject({
      ok: true,
      value: { globalConfigurationCreated: true },
    })
    expect(localOnly).toMatchObject({
      ok: true,
      value: { globalConfigurationCreated: false },
    })
  })

  it('publishes a static Compose definition for the registered Sandbox', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)

    vi.mocked(editGlobal).mockResolvedValueOnce({
      version: 1,
      node: ['24', '22'],
      agent: ['claude-code', 'agy'],
      agent_notifications: true,
    })
    vi.mocked(editLocal).mockResolvedValueOnce({
      version: 1,
      node: '22',
      ports: ['3000:3000', 'APP_PORT:5173:5173'],
    })
    const project = await initializeProject({ root: projectRoot, devboxHome })
    if (!project.ok) {
      throw new Error(project.error.observed)
    }
    await expect(
      readFile(join(devboxHome, 'agents', 'claude', '.claude.json'), 'utf8'),
    ).resolves.toBe('{}\n')
    expect(
      parse(await readFile(join(project.value.stateDirectory, 'compose.yaml'), 'utf8')),
    ).toEqual({
      name: 'devbox-project',
      'x-devbox': {
        version: 1,
        project_root: projectRoot,
        container_name: 'devbox-project',
        sandbox_service: 'devbox',
      },
      services: {
        devbox: {
          image: 'devbox-workspace:latest',
          hostname: 'devbox',
          container_name: 'devbox-project',
          working_dir: '/workspace/project',
          environment: {
            NODE_VERSION: '22',
            PULSE_SERVER: 'unix:/tmp/pulse-socket',
          },
          ports: ['3000:3000', '${APP_PORT:-5173}:5173'],
          volumes: [
            {
              type: 'bind',
              source: projectRoot,
              target: '/workspace/project',
            },
            {
              type: 'volume',
              source: 'devbox-claude',
              target: '/home/devbox/.claude',
            },
            {
              type: 'volume',
              source: 'devbox-agy',
              target: '/home/devbox/.gemini',
            },
            {
              type: 'bind',
              source: join(devboxHome, 'agents', 'claude', '.claude.json'),
              target: '/home/devbox/.claude.json',
            },
            {
              type: 'bind',
              source: '/mnt/wslg/runtime-dir/pulse/native',
              target: '/tmp/pulse-socket',
              read_only: true,
            },
          ],
        },
      },
      volumes: {
        'devbox-claude': { name: 'devbox-claude', external: true },
        'devbox-agy': { name: 'devbox-agy', external: true },
      },
    })
  })

  it('preserves existing Claude host configuration while regenerating Compose', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    vi.mocked(editGlobal).mockResolvedValueOnce({
      version: 1,
      node: ['24'],
      agent: ['claude-code'],
      agent_notifications: false,
    })
    vi.mocked(editLocal).mockResolvedValueOnce({ version: 1, node: '24', ports: [] })
    const project = await initializeProject({ root: projectRoot, devboxHome })
    expect(project).toMatchObject({ ok: true, value: { created: true } })
    const configuration = join(devboxHome, 'agents', 'claude', '.claude.json')
    await writeFile(configuration, '{"theme":"dark"}\n')

    vi.mocked(editLocal).mockResolvedValueOnce({ version: 1, node: '24', ports: ['3000:3000'] })
    const reconfigured = await configureLocalProject({ root: projectRoot, devboxHome })

    expect(reconfigured).toMatchObject({ ok: true, value: { changed: true } })
    await expect(readFile(configuration, 'utf8')).resolves.toBe('{"theme":"dark"}\n')
  })

  it.each(['global', 'local'] as const)(
    'rejects catalog-external interactive %s input during initialization without writing state',
    async scope => {
      const sandbox = await temporaryDirectory()
      const root = join(sandbox, 'project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await mkdir(root)
      if (scope === 'global') {
        vi.mocked(editGlobal).mockResolvedValueOnce({
          version: 1,
          node: ['26'],
          agent: [],
          agent_notifications: true,
        })
      } else {
        vi.mocked(editLocal).mockResolvedValueOnce({ version: 1, node: '26', ports: [] })
      }

      const result = await initializeProject({ root, devboxHome })

      expect(result).toMatchObject({
        ok: false,
        error: { code: `invalid-${scope}-configuration` },
      })
      expect(confirm).not.toHaveBeenCalled()
      await expect(stat(devboxHome)).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )

  it('leaves a registered Project unchanged when init repeats', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    const project = await createProjectState(projectRoot, devboxHome)
    const localPath = join(project.stateDirectory, 'config.yaml')
    const localBefore = 'invalid Local YAML: ['
    const globalBefore = 'invalid Global YAML: ['
    await writeFile(localPath, localBefore)
    await writeFile(join(devboxHome, 'config.yaml'), globalBefore)
    await rm(join(project.stateDirectory, 'compose.yaml'))
    vi.mocked(editGlobal).mockClear()
    vi.mocked(editLocal).mockClear()
    vi.mocked(confirm).mockClear()
    const result = await initializeProject({ root: projectRoot, devboxHome })

    expect(result).toMatchObject({ ok: true, value: { created: false } })
    expect(editGlobal).not.toHaveBeenCalled()
    expect(editLocal).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
    await expect(readFile(join(devboxHome, 'config.yaml'), 'utf8')).resolves.toBe(globalBefore)
    await expect(readFile(localPath, 'utf8')).resolves.toBe(localBefore)
    await expect(stat(join(project.stateDirectory, 'compose.yaml'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('serializes registry roots in exact root order', async () => {
    const sandbox = await temporaryDirectory()
    const firstRoot = join(sandbox, 'z-project')
    const secondRoot = join(sandbox, 'a-project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await Promise.all([mkdir(firstRoot), mkdir(secondRoot)])

    await createProjectState(firstRoot, devboxHome)
    await createProjectState(secondRoot, devboxHome)

    const source = await readFile(join(devboxHome, 'projects.yaml'), 'utf8')
    expect(source.indexOf(secondRoot)).toBeLessThan(source.indexOf(firstRoot))
  })

  it('assigns colliding path-derived identities independently from Sandbox names', async () => {
    const sandbox = await temporaryDirectory()
    const firstRoot = join(sandbox, 'a-b', 'c')
    const secondRoot = join(sandbox, 'a', 'b-c')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await Promise.all([
      mkdir(firstRoot, { recursive: true }),
      mkdir(secondRoot, { recursive: true }),
    ])

    const first = await createProjectState(firstRoot, devboxHome)
    const second = await createProjectState(secondRoot, devboxHome)

    expect(second.stateDirectory).toBe(`${first.stateDirectory}-2`)
    const registry = parse(await readFile(join(devboxHome, 'projects.yaml'), 'utf8')) as {
      projects: Record<string, { identity: string; name: string }>
    }
    expect(registry.projects[firstRoot]).toMatchObject({ name: 'project-c' })
    expect(registry.projects[secondRoot]).toMatchObject({ name: 'b-c' })
    expect(registry.projects[firstRoot]!.identity).not.toBe(registry.projects[secondRoot]!.identity)
    await expect(readFile(join(first.stateDirectory, 'config.yaml'), 'utf8')).resolves.toContain(
      'node:',
    )
    await expect(readFile(join(second.stateDirectory, 'config.yaml'), 'utf8')).resolves.toContain(
      'node:',
    )
  })

  it('uses the persisted Sandbox name rather than state-directory naming in Compose', async () => {
    const sandbox = await temporaryDirectory()
    const firstRoot = join(sandbox, 'first-parent', 'shared project')
    const secondRoot = join(sandbox, 'second-parent', 'shared project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await Promise.all([
      mkdir(firstRoot, { recursive: true }),
      mkdir(secondRoot, { recursive: true }),
    ])

    await createProjectState(firstRoot, devboxHome)
    const second = await createProjectState(secondRoot, devboxHome)
    expect(basename(second.stateDirectory)).not.toBe('shared-project-2')
    expect(
      parse(await readFile(join(second.stateDirectory, 'compose.yaml'), 'utf8')),
    ).toMatchObject({
      name: 'devbox-shared-project-2',
      services: {
        devbox: {
          container_name: 'devbox-shared-project-2',
          working_dir: '/workspace/shared-project-2',
        },
      },
    })
  })

  it('assigns colliding Sandbox names independently from path-derived identities', async () => {
    const sandbox = await temporaryDirectory()
    const firstRoot = join(sandbox, 'first-parent', 'shared project')
    const secondRoot = join(sandbox, 'second-parent', 'shared project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await Promise.all([
      mkdir(firstRoot, { recursive: true }),
      mkdir(secondRoot, { recursive: true }),
    ])

    const first = await createProjectState(firstRoot, devboxHome)
    const second = await createProjectState(secondRoot, devboxHome)

    expect(first.stateDirectory).not.toBe(second.stateDirectory)
    const registry = parse(await readFile(join(devboxHome, 'projects.yaml'), 'utf8')) as {
      projects: Record<string, { identity: string; name: string }>
    }
    expect(registry.projects[firstRoot]).toMatchObject({ name: 'shared-project' })
    expect(registry.projects[secondRoot]).toMatchObject({ name: 'shared-project-2' })
    expect(registry.projects[firstRoot]!.identity).not.toBe(registry.projects[secondRoot]!.identity)
  })

  it('does not adopt an unregistered residual state directory', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    const residual = projectStateDirectory(sandboxIdentity(projectRoot), devboxHome)
    await mkdir(projectRoot)
    await mkdir(residual, { recursive: true })
    await writeFile(join(residual, 'sentinel'), 'keep me\n')

    const result = await createProjectState(projectRoot, devboxHome)

    expect(result.stateDirectory).toBe(`${residual}-2`)
    await expect(readFile(join(residual, 'sentinel'), 'utf8')).resolves.toBe('keep me\n')
  })

  it('fails closed on a legacy registry entry without writing state', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    await mkdir(devboxHome, { recursive: true })
    await writeFile(
      join(devboxHome, 'projects.yaml'),
      `version: 1\nprojects:\n  ${projectRoot}: legacy-identity\n`,
    )

    const result = await initializeProject({ root: projectRoot, devboxHome })

    expect(result).toMatchObject({ ok: false, error: { code: 'invalid-project-registry' } })
    await expect(stat(join(devboxHome, 'config.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a persisted Sandbox name with a line terminator', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    await mkdir(devboxHome, { recursive: true })
    await writeFile(
      join(devboxHome, 'projects.yaml'),
      `version: 1\nprojects:\n  ${projectRoot}:\n    identity: valid-identity\n    name: "project\\n"\n`,
    )

    const result = await initializeProject({ root: projectRoot, devboxHome })

    expect(result).toMatchObject({ ok: false, error: { code: 'invalid-project-registry' } })
  })

  it('rejects a one-character persisted Sandbox name', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    await mkdir(devboxHome, { recursive: true })
    await writeFile(
      join(devboxHome, 'projects.yaml'),
      `version: 1\nprojects:\n  ${projectRoot}:\n    identity: valid-identity\n    name: a\n`,
    )

    const result = await initializeProject({ root: projectRoot, devboxHome })

    expect(result).toMatchObject({ ok: false, error: { code: 'invalid-project-registry' } })
  })

  it('configures Global state before Local state only when Global state is absent', async () => {
    const sandbox = await temporaryDirectory()
    const firstRoot = join(sandbox, 'first')
    const secondRoot = join(sandbox, 'second')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await Promise.all([mkdir(firstRoot), mkdir(secondRoot)])
    vi.mocked(editGlobal).mockImplementation(async () => ({
      version: 1,
      node: ['22'],

      agent: [],
      agent_notifications: false,
    }))
    vi.mocked(editLocal).mockImplementation(async (_configuration, globalConfiguration) => ({
      version: 1,
      node: globalConfiguration.node[0] ?? null,
      ports: [],
    }))
    const firstResult = await initializeProject({ root: firstRoot, devboxHome })

    vi.mocked(editGlobal).mockImplementation(async () => {
      throw new Error('Global configuration prompt must not run when Global state exists.')
    })
    vi.mocked(editLocal).mockImplementation(async (_configuration, globalConfiguration) => ({
      version: 1,
      node: globalConfiguration.node[0] ?? null,
      ports: [],
    }))
    const secondResult = await initializeProject({ root: secondRoot, devboxHome })

    expect(firstResult).toMatchObject({ ok: true, value: { created: true } })
    expect(secondResult).toMatchObject({ ok: true, value: { created: true } })
    if (!firstResult.ok || !secondResult.ok) {
      throw new Error('Project initialization failed.')
    }
    expect(parse(await readFile(join(devboxHome, 'config.yaml'), 'utf8'))).toMatchObject({
      node: ['22'],
      agent_notifications: false,
    })
    expect(
      parse(await readFile(join(firstResult.value.stateDirectory, 'config.yaml'), 'utf8')),
    ).toMatchObject({ node: '22' })
    expect(
      parse(await readFile(join(secondResult.value.stateDirectory, 'config.yaml'), 'utf8')),
    ).toMatchObject({ node: '22' })
  })
})

describe('configuration boundaries', () => {
  it.each(['local', 'global'] as const)(
    'publishes manually edited %s YAML without form changes and leaves identical files untouched',
    async scope => {
      const sandbox = await temporaryDirectory()
      const firstRoot = join(sandbox, 'first-project')
      const secondRoot = join(sandbox, 'second-project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await Promise.all([mkdir(firstRoot), mkdir(secondRoot)])
      const first = await createProjectState(firstRoot, devboxHome)
      const second = await createProjectState(secondRoot, devboxHome)
      const firstComposePath = join(first.stateDirectory, 'compose.yaml')
      const secondComposePath = join(second.stateDirectory, 'compose.yaml')
      const secondBefore = await readFile(secondComposePath, 'utf8')
      const yamlPath =
        scope === 'local'
          ? join(first.stateDirectory, 'config.yaml')
          : join(devboxHome, 'config.yaml')
      const manualYaml =
        scope === 'local'
          ? '# manual ports\nversion: 1\nnode: "24"\nports:\n  - 3000:3000\n'
          : '# manual Agents\nversion: 1\nnode: ["24"]\nagent: [codex]\nagent_notifications: false\n'
      await writeFile(yamlPath, manualYaml)
      // Global refresh includes retained registrations whose Project root is absent.
      if (scope === 'global') {
        await rm(secondRoot, { recursive: true })
      }
      const configure = () =>
        scope === 'local'
          ? configureLocalProject({ root: firstRoot, devboxHome })
          : configureGlobal({ devboxHome })

      expect(await configure()).toMatchObject({ ok: true, value: { scope, changed: true } })
      const definition = parse(await readFile(firstComposePath, 'utf8'))
      if (scope === 'local') {
        expect(definition.services.devbox.ports).toEqual(['3000:3000'])
        await expect(readFile(secondComposePath, 'utf8')).resolves.toBe(secondBefore)
      } else {
        for (const path of [firstComposePath, secondComposePath]) {
          expect(parse(await readFile(path, 'utf8')).volumes).toEqual({
            'devbox-codex': { name: 'devbox-codex', external: true },
          })
        }
      }
      await expect(readFile(yamlPath, 'utf8')).resolves.toBe(manualYaml)

      const paths = [
        yamlPath,
        join(devboxHome, 'projects.yaml'),
        firstComposePath,
        secondComposePath,
      ]
      const before = await Promise.all(paths.map(path => stat(path)))
      expect(await configure()).toMatchObject({ ok: true, value: { scope, changed: false } })
      const after = await Promise.all(paths.map(path => stat(path)))
      expect(after.map(value => [value.ino, value.mtimeMs])).toEqual(
        before.map(value => [value.ino, value.mtimeMs]),
      )
    },
  )

  it.each(['local', 'global'] as const)(
    'does not refresh definitions after declining an unchanged %s form',
    async scope => {
      const sandbox = await temporaryDirectory()
      const root = join(sandbox, 'project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await mkdir(root)
      const project = await createProjectState(root, devboxHome)
      const composePath = join(project.stateDirectory, 'compose.yaml')
      const retained = await readFile(composePath, 'utf8')
      await writeFile(
        join(project.stateDirectory, 'config.yaml'),
        'version: 1\nnode: "24"\nports: ["3000:3000"]\n',
      )

      vi.mocked(confirm).mockImplementation(async () => false)
      const result =
        scope === 'local'
          ? await configureLocalProject({ root, devboxHome })
          : await configureGlobal({ devboxHome })

      expect(result).toMatchObject({ ok: true, value: { changed: false } })
      await expect(readFile(composePath, 'utf8')).resolves.toBe(retained)
    },
  )

  it('edits only the current registered Project Local configuration', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    const project = await createProjectState(projectRoot, devboxHome)
    const unrelatedRoot = join(sandbox, 'unrelated-project')
    await mkdir(unrelatedRoot)
    const unrelated = await createProjectState(unrelatedRoot, devboxHome)
    const unrelatedLocalPath = join(unrelated.stateDirectory, 'config.yaml')
    const unrelatedComposePath = join(unrelated.stateDirectory, 'compose.yaml')
    const unrelatedYaml = 'invalid unrelated Local YAML: ['
    await writeFile(unrelatedLocalPath, unrelatedYaml)
    const unrelatedCompose = await readFile(unrelatedComposePath, 'utf8')
    const globalPath = join(devboxHome, 'config.yaml')
    const registryPath = join(devboxHome, 'projects.yaml')
    const globalBefore = await readFile(globalPath, 'utf8')
    const registryBefore = await readFile(registryPath, 'utf8')

    let confirmation:
      | { readonly message: string; readonly details?: ConfirmationDetails }
      | undefined
    vi.mocked(confirm).mockImplementation(async (message, details) => {
      confirmation = { message, details }
      return true
    })
    vi.mocked(editLocal).mockResolvedValueOnce({ version: 1, node: null, ports: [] })
    const result = await configureLocalProject({ root: projectRoot, devboxHome })

    expect(result).toEqual({
      ok: true,
      value: { scope: 'local', root: projectRoot, changed: true },
    })
    expect(confirmation).toMatchObject({
      message: 'Save Project configuration?',
      details: {
        title: 'Review configuration',
        sections: [{ title: `Project: ${projectRoot}` }],
      },
    })
    await expect(readFile(globalPath, 'utf8')).resolves.toBe(globalBefore)
    await expect(readFile(registryPath, 'utf8')).resolves.toBe(registryBefore)
    await expect(readFile(unrelatedLocalPath, 'utf8')).resolves.toBe(unrelatedYaml)
    await expect(readFile(unrelatedComposePath, 'utf8')).resolves.toBe(unrelatedCompose)
    await expect(readFile(join(project.stateDirectory, 'config.yaml'), 'utf8')).resolves.toContain(
      'node: null',
    )
    expect(
      parse(await readFile(join(project.stateDirectory, 'compose.yaml'), 'utf8')),
    ).not.toHaveProperty('services.devbox.environment.NODE_VERSION')
    expect(
      parse(await readFile(join(project.stateDirectory, 'compose.yaml'), 'utf8')),
    ).not.toHaveProperty('services.devbox.ports')
  })

  it('regenerates every affected Project definition after a Global change', async () => {
    const sandbox = await temporaryDirectory()
    const firstRoot = join(sandbox, 'first-project')
    const secondRoot = join(sandbox, 'second-project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await Promise.all([mkdir(firstRoot), mkdir(secondRoot)])
    const first = await createProjectState(firstRoot, devboxHome)
    const second = await createProjectState(secondRoot, devboxHome)

    let confirmation:
      | { readonly message: string; readonly details?: ConfirmationDetails }
      | undefined
    vi.mocked(confirm).mockImplementation(async (message, details) => {
      confirmation = { message, details }
      return true
    })
    vi.mocked(editGlobal).mockResolvedValueOnce({
      version: 1,
      node: ['24'],
      agent: ['codex'],
      agent_notifications: false,
    })
    const result = await configureGlobal({ devboxHome })

    expect(result).toEqual({ ok: true, value: { scope: 'global', changed: true } })
    expect(confirmation).toMatchObject({
      message: 'Save Global configuration?',
      details: {
        title: 'Review configuration',
        sections: [{ title: 'Global configuration' }],
      },
    })
    await Promise.all(
      [first, second].map(async project => {
        expect(
          parse(await readFile(join(project.stateDirectory, 'compose.yaml'), 'utf8')),
        ).toMatchObject({
          services: {
            devbox: {
              environment: { NODE_VERSION: '24' },
              volumes: expect.arrayContaining([
                {
                  type: 'volume',
                  source: 'devbox-codex',
                  target: '/home/devbox/.codex',
                },
              ]),
            },
          },
          volumes: {
            'devbox-codex': { name: 'devbox-codex', external: true },
          },
        })
      }),
    )
  })

  it('locks every registered Project before changing Global configuration', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    await createProjectState(projectRoot, devboxHome)
    const entered = deferred()
    const release = deferred()
    const running = withStateLocks(
      { devboxHome, global: false, projectRoots: [projectRoot] },
      async () => {
        entered.resolve()
        await release.promise
        return success(undefined)
      },
    )
    await entered.promise

    try {
      vi.mocked(editGlobal).mockImplementation(async () => {
        throw new Error('Global configuration prompt must not run while a Project is locked.')
      })
      const result = await configureGlobal({ devboxHome })

      expect(result).toMatchObject({
        ok: false,
        error: { code: 'command-lock-busy', observed: expect.stringContaining('Project') },
      })
    } finally {
      release.resolve()
      await running
    }
  })

  it.each(['global', 'local'] as const)(
    'fails closed when the required %s configuration is missing',
    async scope => {
      const sandbox = await temporaryDirectory()
      const projectRoot = join(sandbox, 'project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await mkdir(projectRoot)
      const project = await createProjectState(projectRoot, devboxHome)
      await rm(join(scope === 'global' ? devboxHome : project.stateDirectory, 'config.yaml'))

      const result = await configureLocalProject({ root: projectRoot, devboxHome })

      expect(result).toMatchObject({
        ok: false,
        error: { code: `missing-${scope}-configuration` },
      })
    },
  )

  it.each(['editor', 'confirmation'] as const)(
    'preserves configuration and definition when Local %s is cancelled',
    async stage => {
      const sandbox = await temporaryDirectory()
      const root = join(sandbox, 'project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await mkdir(root)
      const project = await createProjectState(root, devboxHome)
      const paths = [
        join(devboxHome, 'config.yaml'),
        join(project.stateDirectory, 'config.yaml'),
        join(project.stateDirectory, 'compose.yaml'),
      ]
      const before = await Promise.all(paths.map(path => readFile(path, 'utf8')))
      vi.mocked(stage === 'editor' ? editLocal : confirm).mockRejectedValueOnce(
        new InterruptedError(),
      )

      await expect(configureLocalProject({ root, devboxHome })).rejects.toBeInstanceOf(
        InterruptedError,
      )

      expect(await Promise.all(paths.map(path => readFile(path, 'utf8')))).toEqual(before)
    },
  )

  it.each(['global', 'project'] as const)(
    'does not enter Local interaction while the required %s lock is busy',
    async scope => {
      const sandbox = await temporaryDirectory()
      const root = join(sandbox, 'project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await mkdir(root)
      await createProjectState(root, devboxHome)
      vi.mocked(editLocal).mockClear()
      vi.mocked(confirm).mockClear()
      const entered = deferred()
      const release = deferred()
      const running = withStateLocks(
        {
          devboxHome,
          global: scope === 'global',
          projectRoots: scope === 'project' ? [root] : [],
        },
        async () => {
          entered.resolve()
          await release.promise
          return success(undefined)
        },
      )
      await entered.promise
      try {
        const result = await configureLocalProject({ root, devboxHome })

        expect(result).toMatchObject({ ok: false, error: { code: 'command-lock-busy' } })
        expect(editLocal).not.toHaveBeenCalled()
        expect(confirm).not.toHaveBeenCalled()
      } finally {
        release.resolve()
        await running
      }
    },
  )

  it('does not write Local configuration when configuration confirmation is declined', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    const project = await createProjectState(projectRoot, devboxHome)
    const localPath = join(project.stateDirectory, 'config.yaml')
    const before = await readFile(localPath, 'utf8')

    vi.mocked(confirm).mockResolvedValue(false)
    vi.mocked(editLocal).mockResolvedValueOnce({ version: 1, node: null, ports: [] })
    const result = await configureLocalProject({ root: projectRoot, devboxHome })

    expect(result).toEqual({
      ok: true,
      value: { scope: 'local', root: projectRoot, changed: false },
    })
    await expect(readFile(localPath, 'utf8')).resolves.toBe(before)
  })

  it('rejects invalid manually edited Local YAML without replacing it', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    const project = await createProjectState(projectRoot, devboxHome)
    const localPath = join(project.stateDirectory, 'config.yaml')
    await writeFile(localPath, 'version: 1\nnode: "24"\nunknown: true\n')
    const invalidBefore = await readFile(localPath, 'utf8')

    const result = await configureLocalProject({ root: projectRoot, devboxHome })

    expect(result).toMatchObject({ ok: false, error: { code: 'invalid-local-configuration' } })
    await expect(readFile(localPath, 'utf8')).resolves.toBe(invalidBefore)
  })

  it('rejects catalog-external interactive Global and Local input before persistence', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    const project = await createProjectState(projectRoot, devboxHome)
    const globalPath = join(devboxHome, 'config.yaml')
    const localPath = join(project.stateDirectory, 'config.yaml')
    const globalBefore = await readFile(globalPath, 'utf8')
    const localBefore = await readFile(localPath, 'utf8')

    vi.mocked(editGlobal).mockImplementation(async () => ({
      version: 1,
      node: ['26'],
      agent: [],
      agent_notifications: true,
    }))
    const globalResult = await configureGlobal({ devboxHome })
    vi.mocked(editLocal).mockImplementation(async () => ({ version: 1, node: '26', ports: [] }))
    const localResult = await configureLocalProject({ root: projectRoot, devboxHome })

    expect(globalResult).toMatchObject({
      ok: false,
      error: { code: 'invalid-global-configuration' },
    })
    expect(localResult).toMatchObject({
      ok: false,
      error: { code: 'invalid-local-configuration' },
    })
    await expect(readFile(globalPath, 'utf8')).resolves.toBe(globalBefore)
    await expect(readFile(localPath, 'utf8')).resolves.toBe(localBefore)
  })

  it('replaces a Missing-root Project Selected Node Runtime before removing it globally', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    const project = await createProjectState(projectRoot, devboxHome)
    await rm(projectRoot, { recursive: true, force: true })

    vi.mocked(selectNodeReplacement).mockImplementation(async configuration => ({
      ...configuration,
      node: null,
    }))
    vi.mocked(editGlobal).mockResolvedValueOnce({
      version: 1,
      node: [],
      agent: [],
      agent_notifications: true,
    })
    const result = await configureGlobal({ devboxHome })

    expect(result).toEqual({ ok: true, value: { scope: 'global', changed: true } })
    expect(parse(await readFile(join(devboxHome, 'config.yaml'), 'utf8'))).toMatchObject({
      node: [],
    })
    expect(
      parse(await readFile(join(project.stateDirectory, 'config.yaml'), 'utf8')),
    ).toMatchObject({
      node: null,
      ports: ['APP_PORT:5173:5173'],
    })
  })
})

describe('Project removal', () => {
  it('preserves state and registry when cancellation arrives as Compose finishes', async () => {
    const sandbox = await temporaryDirectory()
    const root = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'home')
    await mkdir(root)
    const project = await createProjectState(root, devboxHome)
    const paths = [
      join(devboxHome, 'projects.yaml'),
      join(project.stateDirectory, 'config.yaml'),
      join(project.stateDirectory, 'compose.yaml'),
    ]
    const before = await Promise.all(paths.map(path => readFile(path, 'utf8')))
    const controller = new AbortController()
    vi.mocked(runDirectHostCommand).mockImplementationOnce(async () => {
      controller.abort()
    })
    await expect(
      removeProject({ root, devboxHome, yes: true, signal: controller.signal }),
    ).rejects.toBeInstanceOf(InterruptedError)
    expect(await Promise.all(paths.map(path => readFile(path, 'utf8')))).toEqual(before)
    expect(await removeProject({ root, devboxHome, yes: true })).toMatchObject({
      ok: true,
      value: { removed: true },
    })
  })

  it('tears down the current Project Sandbox before removing its state', async () => {
    const sandbox = await temporaryDirectory()
    const firstRoot = join(sandbox, 'a-b', 'c')
    const secondRoot = join(sandbox, 'a', 'b-c')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await Promise.all([
      mkdir(firstRoot, { recursive: true }),
      mkdir(secondRoot, { recursive: true }),
    ])
    const first = await createProjectState(firstRoot, devboxHome)
    const second = await createProjectState(secondRoot, devboxHome)
    vi.mocked(runDirectHostCommand).mockImplementation(async () => {
      await expect(readFile(join(first.stateDirectory, 'compose.yaml'), 'utf8')).resolves.toContain(
        'services:',
      )
      const registry = parse(await readFile(join(devboxHome, 'projects.yaml'), 'utf8'))
      expect(registry.projects[firstRoot].identity).toBe(basename(first.stateDirectory))
    })

    const result = await removeProject({
      root: firstRoot,
      devboxHome,
      yes: true,
    })

    expect(result).toEqual({ ok: true, value: { root: firstRoot, removed: true } })
    expect(vi.mocked(runDirectHostCommand).mock.calls.map(([file, args]) => [file, args])).toEqual([
      ['docker', ['compose', '--file', join(first.stateDirectory, 'compose.yaml'), 'down']],
    ])
    await expect(stat(first.stateDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(second.stateDirectory)).resolves.toMatchObject({
      isDirectory: expect.any(Function),
    })
    const registry = parse(await readFile(join(devboxHome, 'projects.yaml'), 'utf8')) as {
      projects: Record<string, { identity: string; name: string }>
    }
    expect(registry.projects[firstRoot]).toBeUndefined()
    expect(registry.projects[secondRoot]!.identity).toBe(basename(second.stateDirectory))
  })

  it('preserves Project state and registration when teardown fails', async () => {
    const sandbox = await temporaryDirectory()
    const projectRoot = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(projectRoot)
    const project = await createProjectState(projectRoot, devboxHome)
    vi.mocked(runDirectHostCommand).mockRejectedValueOnce(new Error('Docker Compose failed'))

    await expect(
      removeProject({
        root: projectRoot,
        devboxHome,
        yes: true,
      }),
    ).rejects.toThrow('Docker Compose failed')

    await expect(stat(project.stateDirectory)).resolves.toMatchObject({
      isDirectory: expect.any(Function),
    })
    const registry = parse(await readFile(join(devboxHome, 'projects.yaml'), 'utf8')) as {
      projects: Record<string, { identity: string; name: string }>
    }
    expect(registry.projects[projectRoot]!.identity).toBe(basename(project.stateDirectory))
  })

  it('keeps all Project state when removal confirmation is refused', async () => {
    const sandbox = await temporaryDirectory()
    const root = join(sandbox, 'project')
    const devboxHome = join(sandbox, 'user-state', '.devbox')
    await mkdir(root)
    const project = await createProjectState(root, devboxHome)
    const paths = [
      join(devboxHome, 'config.yaml'),
      join(devboxHome, 'projects.yaml'),
      join(project.stateDirectory, 'config.yaml'),
      join(project.stateDirectory, 'compose.yaml'),
    ]
    const before = await Promise.all(paths.map(path => readFile(path, 'utf8')))
    const confirmRemoval = vi.fn(async () => false)

    expect(await removeProject({ root, devboxHome, confirm: confirmRemoval })).toEqual({
      ok: true,
      value: { root, removed: false },
    })
    expect(confirmRemoval).toHaveBeenCalledWith(
      `Remove Project ${root}, its Sandbox, and Devbox state?`,
    )
    expect(runHostCommand).not.toHaveBeenCalled()
    expect(runDirectHostCommand).not.toHaveBeenCalled()
    expect(await Promise.all(paths.map(path => readFile(path, 'utf8')))).toEqual(before)
  })

  it.each(['Global', 'Project'] as const)(
    'refuses removal while the %s lock is busy without confirmation or side effects',
    async scope => {
      const sandbox = await temporaryDirectory()
      const root = join(sandbox, 'project')
      const devboxHome = join(sandbox, 'user-state', '.devbox')
      await mkdir(root)
      const project = await createProjectState(root, devboxHome)
      const paths = [
        join(devboxHome, 'config.yaml'),
        join(devboxHome, 'projects.yaml'),
        join(project.stateDirectory, 'config.yaml'),
        join(project.stateDirectory, 'compose.yaml'),
      ]
      const before = await Promise.all(paths.map(path => readFile(path, 'utf8')))
      const confirmRemoval = vi.fn(async () => true)

      const held = await withStateLocks(
        {
          devboxHome,
          global: scope === 'Global',
          projectRoots: scope === 'Project' ? [root] : [],
        },
        async () => {
          expect(await removeProject({ root, devboxHome, confirm: confirmRemoval })).toMatchObject({
            ok: false,
            error: { code: 'command-lock-busy' },
          })
          expect(confirmRemoval).not.toHaveBeenCalled()
          expect(runHostCommand).not.toHaveBeenCalled()
          expect(runDirectHostCommand).not.toHaveBeenCalled()
          expect(await Promise.all(paths.map(path => readFile(path, 'utf8')))).toEqual(before)
          return success(undefined)
        },
      )
      expect(held).toEqual(success(undefined))
    },
  )
})
