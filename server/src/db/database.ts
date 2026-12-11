import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Pool, type PoolConfig } from 'pg'
import { migrateServerDatabase } from './migrations.js'
import * as schema from './schema.js'

export type ServerOrm = NodePgDatabase<typeof schema>

/** drizzle 事务回调拿到的句柄；事务内必须用它，否则会向池再要一个连接。 */
export type ServerTransaction = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]

/**
 * 事务内外通用的数据库句柄。
 *
 * 主机版（Android）的数据库是单连接 PGlite（`pglite-server.ts` 的硬不变量，池上限也是 1）：
 * 事务已经占住唯一连接时，事务里再走池查询会一直等到 connectionTimeoutMillis 才失败。
 * 因此凡是可能在事务内被调用的读写函数，句柄都应声明成这个类型，由调用方传 tx。
 */
export type ServerDbHandle = ServerOrm | ServerTransaction

export interface ServerDatabase {
  readonly orm: ServerOrm
  close(): Promise<void>
}

// 池不暴露在 ServerDatabase 上：接口被测试替身大量实现，加必填字段会逼它们造一个假池。
// 真正需要池的只有就绪流程与健康探测，走这个查找函数，替身永远查不到、也不会被调用。
const pools = new WeakMap<ServerDatabase, Pool>()

export function databasePool(db: ServerDatabase): Pool {
  const pool = pools.get(db)
  if (!pool) throw new Error('DatabasePoolUnavailable')
  return pool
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

/**
 * 只建池，不连库：服务端要先监听、再异步就绪，数据库不在时也要能把 health 答出来。
 * 池在第一次查询时才真正建连，所以这里不会因为数据库没起来而失败。
 */
export function createDatabase(connectionString = resolveServerDatabaseUrl()): ServerDatabase {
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
  const db: ServerDatabase = { orm: drizzle(pool, { schema }), close: () => pool.end() }
  pools.set(db, pool)
  return db
}

/**
 * 连接 + 版本校验 + 迁移。可重复调用：失败不关池，下一次就绪重试还能用同一份池。
 * @param options.migrate false 时只做连接与版本校验（auth-recovery 这类工具用）。
 */
export async function readyDatabase(
  db: ServerDatabase,
  options: { migrate?: boolean } = {},
): Promise<void> {
  const client = await databasePool(db).connect()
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
  } catch (error) {
    // 出错时把连接销毁而不是还回池：半开连接留在池里会让下一个请求再挂一次。
    client.release(error instanceof Error ? error : new Error(String(error)))
    throw error
  }
  client.release()
}

/** 建池并立刻完成连接 + 迁移。工具类入口（auth-recovery 等）用；服务端启动走 createDatabase + readyDatabase。 */
export async function openDatabase(
  connectionString = resolveServerDatabaseUrl(),
  options: { migrate?: boolean } = {},
): Promise<ServerDatabase> {
  const db = createDatabase(connectionString)
  try {
    await readyDatabase(db, options)
  } catch (error) {
    await db.close()
    throw error
  }
  return db
}
