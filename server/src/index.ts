import { installLogTimestamps } from './console-log.js'
import { BeeCodeAIServer } from './server.js'

// 先装时间戳再启动：之后所有 console.*（含启动失败、未捕获异常）都带行首时间。
installLogTimestamps()

const server = new BeeCodeAIServer()
async function shutdown(signal: string): Promise<void> {
  console.log(`Received ${signal}, shutting down`)
  await server.stop()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
// 记录后按原语义退出（1）：加 handler 会阻止默认崩溃，必须自己退出，语义不变。
process.on('uncaughtException', (error) => {
  console.error('uncaughtException:', error)
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason)
  process.exit(1)
})
server.start().catch((error) => {
  console.error('Failed to start BeeCodeAI Server', error)
  process.exit(1)
})
