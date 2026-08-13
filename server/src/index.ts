import { BeeCodeAIServer } from './server.js'

const server = new BeeCodeAIServer()
async function shutdown(signal: string): Promise<void> {
  console.log(`Received ${signal}, shutting down`)
  await server.stop()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
server.start().catch((error) => {
  console.error('Failed to start BeeCodeAI Server', error)
  process.exit(1)
})
