import { loadWorkerSession } from './worker-entry-adapter'
import { createWorkerServer } from './worker-server'

function arg(name: string): string {
  const index = process.argv.indexOf(name)
  const value = index >= 0 ? process.argv[index + 1] : undefined
  if (!value) throw new Error(`missing ${name}`)
  return value
}

const sessionId = Number(arg('--session-id'))
if (!Number.isSafeInteger(sessionId) || sessionId <= 0) throw new Error('invalid --session-id')
const daemonBaseUrl = arg('--daemon-url')

const worker = createWorkerServer({
  sessionId,
  daemonBaseUrl,
  loadSession: loadWorkerSession,
  // MiMo V1 can retain transport handles after its explicit close barrier. The
  // Worker is its ownership boundary, so terminate only that isolated runtime
  // after the control server and durable cleanup have completed.
  onClosed: (runtimeType) => {
    if (runtimeType === 'mimocode') process.exit(0)
  },
})

await worker.start()
await worker.closed
