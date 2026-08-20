import { Command } from 'commander'
import { buildId } from '../build-id'
import {
  getPublicCommandEntry,
  type PublicCommandName,
  publicCommandCatalog,
} from './public-command-catalog'
import type { CliCommandServices } from './runtime-services'

function createProgram(): Command {
  const program = new Command()
  program
    .name('beecodeai')
    .description('Beecodeai - AI 编程助手 CLI 工具')
    .version(buildId ?? '开发构建')
    .option('--json', '输出 JSON 格式（便于脚本解析）')
  return program
}

export function createRootProgram(): Command {
  const program = createProgram()
  for (const entry of publicCommandCatalog) {
    program.command(entry.name).description(entry.description)
  }
  program.action(() => program.outputHelp())
  return program
}

export async function createPublicCommandProgram(
  command: PublicCommandName,
  services: CliCommandServices,
): Promise<Command> {
  const program = createProgram()
  const register = await getPublicCommandEntry(command).load()
  register(program, services)
  return program
}

export async function createInternalProgram(): Promise<Command> {
  const program = createProgram()
  const { registerInternalCommands } = await import('./commands/internal')
  registerInternalCommands(program)
  return program
}

export async function runInternal(argv: readonly string[]): Promise<void> {
  await (await createInternalProgram()).parseAsync(['node', 'beecodeai', ...argv])
}
