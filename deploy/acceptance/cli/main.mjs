import { parseCliArguments } from './arguments.mjs'
import { commandHandlers } from './commands.mjs'

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

export async function executeCli(
  argv,
  {
    handlers = commandHandlers,
    writeOutput = (value) => process.stdout.write(`${value}\n`),
    writeError = (value) => process.stderr.write(`${value}\n`),
  } = {},
) {
  let parsed
  try {
    parsed = parseCliArguments(argv)
  } catch (error) {
    writeError(message(error))
    return 2
  }
  try {
    const handler = handlers[parsed.command]
    if (!handler) throw new Error(`Command handler is unavailable: ${parsed.command}`)
    const result = await handler(parsed.options)
    if (result?.paths) writeOutput(`Report: ${result.paths.markdown}`)
    if (result?.status === 'ready') writeOutput('Runtime standard test doctor: ready')
    if (result?.report?.status === 'failed') return 1
    if (result?.report?.status === 'unavailable' || result?.report?.status === 'invalid') return 3
    return 0
  } catch (error) {
    writeError(message(error))
    return 3
  }
}
