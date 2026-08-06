import { parseWorkerGateArgs, runWorkerGate } from './worker-gate'

const options = parseWorkerGateArgs(process.argv.slice(2))
const execve = process.execve
if (!execve) throw new Error('runtime Worker gate requires Node.js process.execve support')
await runWorkerGate({
  ...options,
  pid: process.pid,
  env: process.env,
  fetchImpl: fetch,
  execve,
})
