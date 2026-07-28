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
    if (config.runtimeType === 'pi') {
      const { createPiWorkerSession } = await import('../pi/worker-adapter')
      return createPiWorkerSession(config)
    }
    if (!config.providerEnv) throw new Error('Kimi Worker start config is missing providerEnv')
    const { createKimiWorkerSession } = await import('../kimicode/worker-adapter')
    return createKimiWorkerSession({ ...config, providerEnv: config.providerEnv })
  },
})

await worker.listen()
await worker.closed
