import { spawn } from 'node:child_process'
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
  if (signal?.aborted) {
    throw new InterruptedError()
  }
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

  let spawnError: Error | undefined
  build.once('error', error => {
    spawnError = error
  })
  const exitCode = await new Promise<number | null>(resolve => {
    build.once('close', resolve)
  })
  signal?.removeEventListener('abort', interrupt)

  if (signal?.aborted) {
    throw new InterruptedError()
  }
  if (spawnError !== undefined || exitCode !== 0) {
    return failure({
      kind: 'operational',
      code: 'docker-build-failed',
      observed:
        spawnError === undefined
          ? `Docker failed to build ${invocation.image}.`
          : `Devbox could not start Docker: ${spawnError.message}`,
      nextAction:
        spawnError === undefined
          ? 'Inspect the Docker output above; the prior Workspace image is unchanged.'
          : 'Ensure Docker is installed and executable, then retry devbox build.',
    })
  }
  return success(undefined)
}
