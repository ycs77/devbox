import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { failure, InterruptedError, success, type Result } from '../result.js'

export interface DockerBuildInvocation {
  readonly context: string
  readonly image: string
  readonly noCache: boolean
  readonly buildArgs: {
    readonly USER_ID: string
    readonly GROUP_ID: string
  }
}

export async function runDockerBuild(
  invocation: DockerBuildInvocation,
  signal?: AbortSignal,
): Promise<Result<void>> {
  const build = spawn(
    'docker',
    [
      'build',
      ...(invocation.noCache ? ['--no-cache'] : []),
      '--build-arg',
      `USER_ID=${invocation.buildArgs.USER_ID}`,
      '--build-arg',
      `GROUP_ID=${invocation.buildArgs.GROUP_ID}`,
      '--tag',
      invocation.image,
      '--file',
      join(invocation.context, 'Dockerfile'),
      invocation.context,
    ],
    { stdio: 'inherit' },
  )
  const interrupt = () => build.kill('SIGINT')
  signal?.addEventListener('abort', interrupt, { once: true })

  let spawnFailed = false
  build.on('error', () => {
    spawnFailed = true
  })
  const [exitCode] = (await once(build, 'close')) as [number | null]
  signal?.removeEventListener('abort', interrupt)

  if (signal?.aborted) {
    throw new InterruptedError()
  }
  if (spawnFailed || exitCode !== 0) {
    return failure({
      kind: 'operational',
      code: 'docker-build-failed',
      observed: `Docker failed to build ${invocation.image}.`,
      nextAction: 'Inspect the Docker output above; the prior Workspace image is unchanged.',
    })
  }
  return success(undefined)
}
