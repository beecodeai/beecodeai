import { createPublicCommandProgram, createRootProgram } from './entry-programs'
import { resolveEntryRoute } from './entry-router'
import {
  type CliInvocation,
  type CliRunResult,
  CliRuntime,
  type CliWriter,
  invalidParams,
} from './runtime'
import { createCliCommandServices } from './runtime-services'

function captureWriter(chunks: string[], downstream?: CliWriter): CliWriter {
  return {
    write: (value) => {
      chunks.push(value)
      downstream?.write(value)
    },
  }
}

function configureProgramOutput(program: import('commander').Command, runtime: CliRuntime): void {
  program.exitOverride()
  program.configureOutput({
    writeOut: (value) => runtime.stdout.write(value),
    // commander 的错误文本统一在 catch 转成结构化 InvalidParams，避免重复输出。
    writeErr: () => undefined,
  })
  for (const child of program.commands) configureProgramOutput(child, runtime)
}

function normalizeVerifyRuntimeReportOption(argv: readonly string[]): readonly string[] {
  const daemonIndex = argv.indexOf('daemon')
  if (daemonIndex < 0 || argv[daemonIndex + 1] !== 'verify-runtime') return argv
  const jsonIndex = argv.indexOf('--json', daemonIndex + 2)
  if (jsonIndex < 0 || jsonIndex + 1 >= argv.length) return argv
  // Commander otherwise lets the root boolean --json consume the subcommand's path option.
  return [
    ...argv.slice(0, jsonIndex),
    `--json=${argv[jsonIndex + 1]}`,
    ...argv.slice(jsonIndex + 2),
  ]
}

export function isCommanderError(error: unknown): error is { code: string; message: string } {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  const message = (error as { message?: unknown }).message
  return typeof code === 'string' && code.startsWith('commander.') && typeof message === 'string'
}

export async function runCli(invocation: CliInvocation): Promise<CliRunResult> {
  const stdout: string[] = []
  const stderr: string[] = []
  const argv = normalizeVerifyRuntimeReportOption(invocation.argv)
  const runtime = new CliRuntime({
    ...invocation,
    argv,
    stdout: captureWriter(stdout, invocation.stdout),
    stderr: captureWriter(stderr, invocation.stderr),
  })
  const route = resolveEntryRoute(argv)
  try {
    if (route.kind === 'root-cli') {
      const program = createRootProgram()
      configureProgramOutput(program, runtime)
      await program.parseAsync(['node', 'beecodeai', ...argv])
    } else if (route.kind === 'public-command') {
      const program = await createPublicCommandProgram(
        route.command,
        createCliCommandServices(runtime),
      )
      configureProgramOutput(program, runtime)
      await program.parseAsync(['node', 'beecodeai', ...argv])
    } else {
      runtime.writeError(new Error('内部命令不支持通过 runCli 执行'))
    }
  } catch (error) {
    if (!isCommanderError(error)) runtime.writeError(error)
    else if (!error.code.includes('help') && !error.code.includes('version')) {
      runtime.writeError(invalidParams(error.message.replace(/^error:\s*/, '')))
    }
  }
  return runtime.result(stdout.join(''), stderr.join(''))
}
