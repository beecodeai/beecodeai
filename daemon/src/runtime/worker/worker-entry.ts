import { loadWorkerSession } from './worker-entry-adapter'
import { createWorkerServer } from './worker-server'

function arg(argv: string[], name: string): string {
  const index = argv.indexOf(name)
  const value = index >= 0 ? argv[index + 1] : undefined
  if (!value) throw new Error(`missing ${name}`)
  return value
}

export async function runWorkerEntry(argv: string[]): Promise<void> {
  const sessionId = Number(arg(argv, '--session-id'))
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) throw new Error('invalid --session-id')
  const daemonBaseUrl = arg(argv, '--daemon-url')
  const workerInstanceId = arg(argv, '--worker-instance-id')

  const worker = createWorkerServer({
    sessionId,
    workerInstanceId,
    daemonBaseUrl,
    loadSession: loadWorkerSession,
    onClosed: (runtimeType) => {
      if (runtimeType === 'mimocode') process.exit(0)
    },
  })

  await worker.start()
  await worker.closed
}
