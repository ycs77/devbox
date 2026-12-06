import { execFile as execFileCallback, spawn } from 'node:child_process'
import { failure, InterruptedError, success, type Result } from './result.js'

export class HostCommandError extends Error {
  public constructor(
    file: string,
    args: readonly string[],
    readonly exitCode: number,
    readonly diagnostic?: string,
  ) {
    super(diagnostic ?? `${file} ${args.join(' ')} exited with status ${exitCode}.`)
    this.name = 'HostCommandError'
  }
}

const supportedHostAction = 'Start Docker Desktop and ensure Docker Compose is available.'

export async function runHostCommand(
  file: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new InterruptedError()
  }
  return new Promise<void>((resolve, reject) => {
    let commandError: Error | null = null
    let diagnostic = ''
    // Keep execFile's buffering/maxBuffer; even an early spawn-error callback must await close.
    const command = execFileCallback(file, args, (error, _stdout, stderr) => {
      commandError = error
      diagnostic = stderr
    })
    const interrupt = () => command.kill('SIGINT')
    signal?.addEventListener('abort', interrupt, { once: true })
    command.once('close', () => {
      signal?.removeEventListener('abort', interrupt)
      if (signal?.aborted) {
        reject(new InterruptedError())
      } else if (commandError !== null) {
        reject(hostCommandError(file, args, Object.assign(commandError, { stderr: diagnostic })))
      } else {
        resolve()
      }
    })
  })
}

export async function runDirectHostCommand(
  file: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new InterruptedError()
  }
  return new Promise<void>((resolve, reject) => {
    const command = spawn(file, args, { stdio: 'inherit' })
    const interrupt = () => command.kill('SIGINT')
    signal?.addEventListener('abort', interrupt, { once: true })
    let spawnError: Error | undefined
    command.once('error', error => {
      spawnError = error
    })
    command.once('close', code => {
      signal?.removeEventListener('abort', interrupt)
      if (signal?.aborted) {
        reject(new InterruptedError())
      } else if (spawnError !== undefined) {
        reject(hostCommandError(file, args, spawnError))
      } else if (code === 0) {
        resolve()
      } else {
        reject(new HostCommandError(file, args, code ?? 1))
      }
    })
  })
}

function hostCommandError(file: string, args: readonly string[], error: unknown): HostCommandError {
  if (!(error instanceof Error)) {
    throw error
  }
  const exitCode = 'code' in error && typeof error.code === 'number' ? error.code : 1
  const diagnostic =
    'stderr' in error && typeof error.stderr === 'string' && error.stderr.trim() !== ''
      ? error.stderr.trim()
      : error.message
  return new HostCommandError(file, args, exitCode, diagnostic)
}

export async function validateSupportedHost(signal?: AbortSignal): Promise<Result<void>> {
  for (const [file, args, description] of [
    ['docker', ['--version'], 'Docker'],
    ['docker', ['compose', 'version'], 'Docker Compose'],
  ] as const) {
    try {
      await runHostCommand(file, args, signal)
    } catch (error) {
      if (error instanceof InterruptedError) {
        throw error
      }
      return failure({
        kind: 'validation',
        code: 'missing-host-prerequisite',
        observed: `${description} is unavailable.`,
        nextAction: supportedHostAction,
      })
    }
  }

  return success(undefined)
}
