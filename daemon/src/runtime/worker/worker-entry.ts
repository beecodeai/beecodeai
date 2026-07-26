import { createWorkerServer } from './worker-server'

function arg(name: string): string {
  const index = process.argv.indexOf(name)
  const value = index >= 0 ? process.argv[index + 1] : undefined
  if (!value) throw new Error(`missing ${name}`)
  return value
}

const sessionId = arg('--session-id')
const daemonBaseUrl = arg('--daemon-url')

const worker = createWorkerServer({
  sessionId,
  daemonBaseUrl,
  loadSession: async (config) => {
    const { createPiWorkerSession } = await import('../pi/worker-adapter')
    return createPiWorkerSession(config)
  },
})

await worker.listen()
await worker.closed
