import type { CAC } from 'cac'
import { intro, outro } from '@clack/prompts'
import { cac } from 'cac'
import c from 'picocolors'
import pkg from '../package.json' with { type: 'json' }
import { confirm, selectConfigurationScope } from './configuration/prompter.js'
import { HostCommandError } from './host.js'
import { showLogo } from './logo.js'
import {
  configureGlobal,
  configureLocalProject,
  initializeProject,
  removeProject,
  runSandboxLifecycle,
  runSandboxShell,
} from './project/index.js'
import { failure, InterruptedError, success, type Result } from './result.js'
import { buildWorkspace } from './workspace/build.js'

interface CliSuccess {
  readonly message?: string
}

type CliResult = Result<CliSuccess>

interface CommandOptions {
  readonly yes?: boolean
  readonly cache?: boolean
}

function createCli(signal: AbortSignal, interactive: boolean): CAC {
  const cli = cac('devbox')

  cli.command('').action(() => cli.outputHelp())

  cli
    .command('init', 'Register the current directory as a Devbox Project.')
    .action(async (): Promise<CliResult> => {
      if (!interactive) {
        return interactiveFailure(
          'devbox init requires an interactive terminal.',
          'Run devbox init from a TTY before it writes Project state.',
        )
      }
      console.log()
      showLogo()
      console.log()
      intro(c.bgCyan(' devbox '))
      const result = await initializeProject({ signal })
      if (!result.ok) {
        return result
      }

      if (result.value.confirmed === false) {
        outro('Project registration was not changed.')
        return success({})
      }

      if (!result.value.created) {
        outro('Project is already registered.')
        return success({})
      }

      outro(
        result.value.globalConfigurationCreated
          ? `Next: run ${command('devbox build')} to prepare your workspace, then ${command(
              'devbox up',
            )} to start it.`
          : `Next: run ${command('devbox up')} to start it.`,
      )
      return success({})
    })

  cli
    .command('config', 'Edit Global or Local configuration for the current Project.')
    .action(async (): Promise<CliResult> => {
      if (!interactive) {
        return interactiveFailure(
          'devbox config requires an interactive terminal.',
          'Run devbox config from a TTY, or edit the supported Global or Local YAML directly.',
        )
      }
      intro(c.bgCyan(' devbox '))
      const scope = await selectConfigurationScope({ signal })
      if (scope === 'global') {
        const result = await configureGlobal({ signal })
        if (!result.ok) {
          return result
        }
        outro(
          result.value.changed
            ? `Global configuration updated. Run ${command(
                'devbox build',
              )} to rebuild the Workspace image.`
            : 'Global configuration was not changed.',
        )
        return success({})
      }

      const result = await configureLocalProject({ signal })
      if (!result.ok) {
        return result
      }
      outro(
        result.value.changed
          ? 'Local configuration updated.'
          : 'Local configuration was not changed.',
      )
      return success({})
    })

  cli
    .command('build', 'Build the shared Workspace image from Global configuration.')
    .option('--cache, --no-cache', 'Use Docker layer cache.', { default: true })
    .action(async (options: CommandOptions = {}): Promise<CliResult> => {
      const result = await buildWorkspace({ signal, noCache: options.cache === false })
      if (!result.ok) {
        return result
      }
      return success({ message: `Built Workspace image: ${result.value.image}` })
    })

  cli
    .command('rm', 'Remove the current Project Sandbox and Devbox state.')
    .option('--yes', 'Skip the confirmation prompt.')
    .action(async (options: CommandOptions = {}): Promise<CliResult> => {
      if (!interactive && !options.yes) {
        return interactiveFailure(
          'devbox rm requires a TTY or --yes.',
          'Run devbox rm from a TTY, or pass --yes to confirm removal.',
        )
      }
      const result = await removeProject({
        signal,
        confirm: (message, details) => confirm(message, details, { signal }),
        yes: options.yes,
      })
      if (!result.ok) {
        return result
      }
      return success({
        message: result.value.removed
          ? `Removed Project: ${result.value.root}`
          : 'Project removal was not changed.',
      })
    })

  for (const [command, description] of [
    ['up', 'Start the current Project Sandbox.'],
    ['down', 'Stop and remove the current Project Sandbox.'],
    ['stop', 'Stop the current Project Sandbox.'],
  ] as const) {
    cli.command(command, description).action(async (): Promise<CliResult> => {
      const result = await runSandboxLifecycle(command, { signal })
      return result.ok ? success({}) : result
    })
  }

  cli
    .command('sh', 'Open a shell in the current Project Sandbox.')
    .action(async (): Promise<CliResult> => {
      const result = await runSandboxShell({ signal })
      return result.ok ? success({}) : result
    })

  cli.version(pkg.version)
  cli.help()

  return cli
}

function present(result: CliResult): number {
  if (!result.ok) {
    process.stderr.write(
      `${highlightCommands(result.error.observed)}\n${highlightCommands(result.error.nextAction)}\n`,
    )
    return result.error.kind === 'usage' ? 2 : 1
  }

  if (result.value.message !== undefined) {
    process.stdout.write(`${result.value.message}\n`)
  }

  return 0
}

async function main(): Promise<number> {
  const abortController = new AbortController()
  const interrupt = () => abortController.abort()
  process.once('SIGINT', interrupt)

  const cli = createCli(
    abortController.signal,
    process.stdin.isTTY === true && process.stdout.isTTY === true,
  )

  try {
    cli.parse(process.argv, { run: false })
    if (cli.matchedCommandName === 'sh') {
      process.off('SIGINT', interrupt)
      process.on('SIGINT', interrupt)
    }
    const result = (await cli.runMatchedCommand()) as CliResult | undefined
    return result === undefined ? 0 : present(result)
  } catch (error) {
    if (
      error instanceof InterruptedError ||
      (cli.matchedCommandName !== 'sh' && abortController.signal.aborted)
    ) {
      process.stderr.write('Devbox command interrupted.\n')
      return 130
    }

    if (error instanceof HostCommandError) {
      if (error.diagnostic !== undefined) {
        process.stderr.write(`${error.diagnostic}\n`)
      }
      return error.exitCode
    }

    if (isCacError(error)) {
      process.stderr.write(`${error.message}\n`)
      return 2
    }

    throw error
  } finally {
    process.off('SIGINT', interrupt)
  }
}

function isCacError(error: unknown): error is Error {
  return error instanceof Error && error.name === 'CACError'
}

function command(value: string): string {
  return c.cyan(c.bold(value))
}

function highlightCommands(message: string): string {
  return message.replace(/\bdevbox (?:init|build|config|up|down|stop|sh|rm)\b/g, command)
}

function interactiveFailure(observed: string, nextAction: string): Result<never> {
  return failure({
    kind: 'usage',
    code: 'interactive-terminal-required',
    observed,
    nextAction,
  })
}

process.exitCode = await main()
