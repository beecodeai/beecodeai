import { isPublicCommandName, type PublicCommandName } from './public-command-catalog'

export type EntryRoute =
  | { kind: 'guard' }
  | { kind: 'root-cli' }
  | { kind: 'public-command'; command: PublicCommandName }
  | { kind: 'internal' }

const ROOT_TERMINAL_OPTIONS = new Set(['--help', '-h', '--version', '-V'])

export function resolveEntryRoute(argv: readonly string[]): EntryRoute {
  let index = 0
  while (index < argv.length && argv[index] === '--json') index += 1

  if (index >= argv.length || argv[index] === '--' || ROOT_TERMINAL_OPTIONS.has(argv[index])) {
    return { kind: 'root-cli' }
  }

  const command = argv[index]
  if (command === '__internal') {
    index += 1
    while (index < argv.length && argv[index] === '--json') index += 1
    return argv[index] === 'guard' ? { kind: 'guard' } : { kind: 'internal' }
  }

  if (isPublicCommandName(command)) return { kind: 'public-command', command }
  return { kind: 'root-cli' }
}
