import { loadWorkerSession } from './worker-entry-adapter'
import { WORKER_GATE_PID_ENV } from './worker-gate'
import { createWorkerServer } from './worker-server'

function arg(argv: string[], name: string): string {
  const index = argv.indexOf(name)
  const value = index >= 0 ? argv[index + 1] : undefined
  if (!value) throw new Error(`missing ${name}`)
  return value
}

export function resolveWorkerProcessId(env: NodeJS.ProcessEnv, currentPid: number): number {
  const gatePid = env[WORKER_GATE_PID_ENV]
  if (gatePid === undefined) return currentPid
  const parsed = Number(gatePid)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${WORKER_GATE_PID_ENV} must be a positive integer`)
  }
  return parsed
}

export async function runWorkerEntry(argv: string[]): Promise<void> {
  const sessionId = Number(arg(argv, '--session-id'))
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) throw new Error('invalid --session-id')
  const daemonBaseUrl = arg(argv, '--daemon-url')

  const worker = createWorkerServer({
    sessionId,
    processId: resolveWorkerProcessId(process.env, process.pid),
    daemonBaseUrl,
    loadSession: loadWorkerSession,
    onClosed: (runtimeType) => {
      if (runtimeType === 'mimocode') process.exit(0)
    },
  })

  await worker.start()
  await worker.closed
}
