import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'

// 给「查询超时后重连」用例用的独立 :database 进程：PGlite 同步执行会占满事件循环，
// 同进程里 pg 的 query_timeout 定时器根本没机会触发（这正是要验证的现象）。
const db = new PGlite()
await db.waitReady
const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 1 })
await server.start()
console.log('PORT ' + server.port)

const shutdown = async () => {
  try {
    await server.stop()
    await db.close()
  } finally {
    process.exit(0)
  }
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
