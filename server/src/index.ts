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
// 未知 rejection 降级：记 error 日志后继续服务。
// 这里没有进程看护（手机主机版退出后要等用户手动重启），已知来源都是 DB/socket 这类 I/O；
// 让一次抖动把整个服务带走，代价比「一次操作失败 + 一条日志」大得多。
// 同步代码异常（uncaughtException）仍退出：那更可能意味着进程状态已不可信。
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection:', reason)
})
server.start().catch((error) => {
  console.error('Failed to start BeeCodeAI Server', error)
  process.exit(1)
})
