import { parseWorkerGateArgs, runWorkerGate } from './worker-gate'

export async function runWorkerGateEntry(argv: string[]): Promise<void> {
  const options = parseWorkerGateArgs(argv)
  const execve = process.execve
  if (!execve) throw new Error('runtime Worker gate requires process.execve support')
  await runWorkerGate({
    ...options,
    pid: process.pid,
    env: process.env,
    fetchImpl: fetch,
    execve,
  })
}
