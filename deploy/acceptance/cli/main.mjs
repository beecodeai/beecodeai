import { parseCliArguments } from './arguments.mjs'
import { commandHandlers } from './commands.mjs'
import { suiteExitCode } from '../verifier/suite-report.mjs'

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
    // 单引擎报告是 report，批量是 suite；两者状态口径一致（passed/failed/unavailable/invalid）。
    const status = result?.report?.status ?? result?.suite?.status
    return status === undefined ? 0 : suiteExitCode(status)
  } catch (error) {
    writeError(message(error))
    return 3
  }
}
