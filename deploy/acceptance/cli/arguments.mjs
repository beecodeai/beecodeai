const usage =
  'Usage: beecodeai-runtime-test environment start | verify | run --local | doctor'

export function parseCliArguments(argv) {
  const [command, subcommand, ...rest] = argv
  if (command === 'environment') {
    if (subcommand !== 'start' || rest.length > 0) throw new Error(usage)
    return { command: 'environment-start', options: {} }
  }
  if (command === 'run') {
    if (subcommand !== '--local' || rest.length > 0) {
      throw new Error(`run requires --local. ${usage}`)
    }
    return { command: 'run-local', options: {} }
  }
  if (['verify', 'doctor'].includes(command)) {
    if (subcommand !== undefined) throw new Error(`Unknown option: ${subcommand}`)
    return { command, options: {} }
  }
  if (command === undefined) throw new Error(usage)
  throw new Error(`Unknown command: ${command}. ${usage}`)
}
