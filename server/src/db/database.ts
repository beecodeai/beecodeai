import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Pool, type PoolConfig } from 'pg'
import { migrateServerDatabase } from './migrations.js'
import * as schema from './schema.js'

export type ServerOrm = NodePgDatabase<typeof schema>

export interface ServerDatabase {
  readonly orm: ServerOrm
  close(): Promise<void>
}

export function resolveServerDatabaseUrl(): string {
  const value = process.env.BEECODEAI_SERVER_DATABASE_URL
  if (!value) throw new Error('BEECODEAI_SERVER_DATABASE_URL is required')
  return value
}

function resolvePoolMax(): number {
  const raw = process.env.BEECODEAI_SERVER_DATABASE_POOL_MAX
  if (!raw) return 5
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error('BEECODEAI_SERVER_DATABASE_POOL_MAX must be a positive integer')
  return value
}

export function databasePoolConfig(connectionString: string): PoolConfig {
  return {
    connectionString,
    max: resolvePoolMax(),
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
    // 客户端侧超时：连接被网络静默掐断（半开）时 statement_timeout 永远不会返回，
    // 只有 query_timeout 才能让查询失败，避免调用方无限挂住。
    query_timeout: 30_000,
    lock_timeout: 10_000,
    idleTimeoutMillis: 30_000,
    idle_in_transaction_session_timeout: 30_000,
  }
}

export async function openDatabase(
  connectionString = resolveServerDatabaseUrl(),
  options: { migrate?: boolean } = {},
): Promise<ServerDatabase> {
  const pool = new Pool(databasePoolConfig(connectionString))
  // 数据库端会主动断开空闲连接（PG 重启、维护、踢连接、网络抖动）时，pg 在 Pool 上抛 'error' 事件。
  // 没有监听器就是一个未捕获的 error 事件，Node 会直接终止进程——一次 PG 重启就能打挂整个 Server。
  // 坏连接由 pg 自己从池里摘掉，下一次查询重新建连即可恢复。
  //
  // 只记录 message 和 code：pg-pool 会把整个 client 挂在 error 上（err.client），它的
  // connectionParameters 带明文口令。直接打印 error，等于每次 PG 重启都往日志写一份口令。
  pool.on('error', (error: Error & { code?: string }) => {
    console.error('[db] idle client error', { message: error.message, code: error.code })
  })
  try {
    const client = await pool.connect()
    try {
      const result = await client.query<{ major: number }>(
        "SELECT current_setting('server_version_num')::integer / 10000 AS major",
      )
      // 桌面/容器与服务端镜像已统一到 18；外部部署（--only-server）可能仍是 17，两个大版本都在支持范围内。
      const major = result.rows[0]?.major
      if (major !== 17 && major !== 18)
        throw new Error(
          `BeeCodeAI Server requires PostgreSQL 17 or 18 (received ${major ?? 'unknown'})`,
        )
      if (options.migrate !== false) await migrateServerDatabase(client)
    } finally {
      client.release()
    }
    return { orm: drizzle(pool, { schema }), close: () => pool.end() }
  } catch (error) {
    await pool.end()
    throw error
  }
}
