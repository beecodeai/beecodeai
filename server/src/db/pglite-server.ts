import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { restoreSeedDirectories } from './pglite-seed.js'

/**
 * :db 受管进程入口：在独立进程里跑 PGlite，并通过官方 PG wire 暴露给 :servervm。
 *
 * 为什么必须独立进程：PGlite 的查询在 WASM 里同步执行，跑在 Server 的线程上会把 HTTP/WS/
 * 心跳一起冻住，而且 statement_timeout 是同一事件循环里的 setTimeout，查询期间永远不触发。
 * 放到独立进程后，慢查询只占 :db 自己的线程；卡死由 :server 的心跳看护杀掉重拉。
 *
 * 单连接是安全不变量，不是配置：pglite-socket 的多连接会让扩展协议消息按到达顺序串包
 * （上游 #1046/#977/#1278），第二个连接必须在解析任何消息前被拒绝。写成常量，避免被
 * 环境变量改回多连接。
 */
const MAX_CONNECTIONS = 1

const HEARTBEAT_INTERVAL_MS = 2_000

function fail(message: string): never {
  console.error('[db] ' + message)
  process.exit(1)
}

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) fail(name + ' is required')
  return value
}

/** 首启把构建期种子复制过来，避免在设备上跑 initdb（真机峰值 943MiB，会触发 LMK）。 */
function ensureDataDir(dataDir: string, seedDir: string): void {
  if (existsSync(join(dataDir, 'PG_VERSION'))) return
  if (!existsSync(join(seedDir, 'PG_VERSION'))) {
    fail('data dir and seed both missing: ' + dataDir + ', ' + seedDir)
  }
  const staging = dataDir + '.tmp-' + process.pid
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(dirname(dataDir), { recursive: true })
  console.log('[db] seeding ' + dataDir + ' from ' + seedDir)
  cpSync(seedDir, staging, { recursive: true })
  // 打包只保留文件：种子里 PostgreSQL 启动必需的空目录要按清单重建。
  restoreSeedDirectories(staging, join(import.meta.dirname, 'seed-dirs.txt'))
  rmSync(dataDir, { recursive: true, force: true })
  renameSync(staging, dataDir)
}

function writeHeartbeat(file: string): void {
  const payload = JSON.stringify({ pid: process.pid, at: Date.now() })
  const tmp = file + '.tmp'
  writeFileSync(tmp, payload)
  renameSync(tmp, file)
}

async function main(): Promise<void> {
  const dataDir = requiredEnv('BEECODEAI_DB_DATA_DIR')
  const port = Number(requiredEnv('BEECODEAI_DB_PORT'))
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535)
    fail('invalid BEECODEAI_DB_PORT: ' + port)
  const heartbeat = process.env.BEECODEAI_DB_HEARTBEAT ?? ''
  const seedDir = join(import.meta.dirname, 'seed')

  ensureDataDir(dataDir, seedDir)
  // :server 在绑定前也会删一次；这里再删一次，保证「启动时刻之后的心跳」才是有效心跳。
  if (heartbeat) rmSync(heartbeat, { force: true })

  // PGlite 默认 shared_buffers=128MB、maintenance_work_mem=64MB：在手机上这部分是
  // WASM 堆里实打实的 RSS，真机实测 :db PSS 288MB（其中 232MB 匿名内存）。库只有单连接、
  // 数据量在几十 MB 量级，32MB 缓冲足够，实测能显著压低常驻内存与 LMK 风险。
  const db = new PGlite(dataDir, {
    postgresqlconf: ['shared_buffers=32MB', 'maintenance_work_mem=32MB'],
  })
  await db.waitReady
  console.log('[db] opened ' + dataDir)

  const server = new PGLiteSocketServer({
    db,
    port,
    host: '127.0.0.1',
    maxConnections: MAX_CONNECTIONS,
  })
  await server.start()
  console.log('[db] listening 127.0.0.1:' + port + ' maxConnections=' + MAX_CONNECTIONS)

  let timer: ReturnType<typeof setInterval> | undefined
  if (heartbeat) {
    mkdirSync(dirname(heartbeat), { recursive: true })
    writeHeartbeat(heartbeat)
    // 心跳由事件循环写：查询占满线程时停写，正是 :server 要检测的「卡死」。
    timer = setInterval(() => {
      try {
        writeHeartbeat(heartbeat)
      } catch (error) {
        console.error('[db] heartbeat failed', error)
      }
    }, HEARTBEAT_INTERVAL_MS)
  }

  let stopping = false
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    console.log('[db] ' + signal + ' received, closing')
    if (timer) clearInterval(timer)
    try {
      await server.stop()
    } catch (error) {
      console.error('[db] socket stop failed', error)
    }
    try {
      await db.close()
    } catch (error) {
      console.error('[db] db close failed', error)
    }
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

process.on('uncaughtException', (error) => {
  console.error('[db] uncaught exception', error)
  process.exit(1)
})
process.on('unhandledRejection', (error) => {
  console.error('[db] unhandled rejection', error)
  process.exit(1)
})

await main()
