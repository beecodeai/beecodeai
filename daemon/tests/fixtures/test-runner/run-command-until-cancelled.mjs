import { runCommand } from '../../../scripts/run-test-suite.mjs'

const pidFile = process.argv[2]
if (!pidFile) throw new Error('pid file is required')

try {
  await runCommand(
    {
      name: 'cancellation fixture',
      command: process.execPath,
      args: [new URL('./hang-with-child.mjs', import.meta.url).pathname, pidFile],
    },
    { timeoutMs: 60_000, terminateGraceMs: 100, stdio: 'ignore' },
  )
} catch (error) {
  process.exitCode = error?.exitCode ?? 1
}
