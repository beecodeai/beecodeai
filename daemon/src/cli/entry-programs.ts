import { Command } from 'commander'
import { buildId } from '../build-id'
import { initializeSessionContext } from '../session-context'
import {
  getPublicCommandEntry,
  type PublicCommandName,
  publicCommandCatalog,
} from './public-command-catalog'
import { setGlobalOpts } from './shared'

function createProgram(initializeActions = true): Command {
  const program = new Command()
  program
    .name('beecodeai')
    .description('Beecodeai - AI 编程助手 CLI 工具')
    .version(buildId ?? '开发构建')
    .option('--json', '输出 JSON 格式（便于脚本解析）')
  if (initializeActions) {
    program.hook('preAction', (command) => {
      initializeSessionContext()
      setGlobalOpts(command.optsWithGlobals())
    })
  }
  return program
}

export function createRootProgram(showHelpByDefault = true): Command {
  const program = createProgram(false)
  for (const entry of publicCommandCatalog) {
    program.command(entry.name).description(entry.description)
  }
  if (showHelpByDefault) program.action(() => program.outputHelp())
  return program
}

export async function createPublicCommandProgram(command: PublicCommandName): Promise<Command> {
  const program = createProgram()
  const register = await getPublicCommandEntry(command).load()
  register(program)
  return program
}

export async function createInternalProgram(): Promise<Command> {
  const program = createProgram()
  const { registerInternalCommands } = await import('./commands/internal')
  registerInternalCommands(program)
  return program
}

export function shouldShowRootHelpByDefault(argv: readonly string[]): boolean {
  return (
    argv.every((value) => value === '--json') ||
    argv.some((value) => ['--help', '-h', '--version', '-V'].includes(value))
  )
}

export async function runRootCli(argv: readonly string[]): Promise<void> {
  const showHelpByDefault = shouldShowRootHelpByDefault(argv)
  await createRootProgram(showHelpByDefault).parseAsync(['node', 'beecodeai', ...argv])
}

export async function runPublicCommand(
  command: PublicCommandName,
  argv: readonly string[],
): Promise<void> {
  await (await createPublicCommandProgram(command)).parseAsync(['node', 'beecodeai', ...argv])
}

export async function runInternal(argv: readonly string[]): Promise<void> {
  await (await createInternalProgram()).parseAsync(['node', 'beecodeai', ...argv])
}
