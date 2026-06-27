/**
 * SQLite 数据库单例 — drizzle-orm + better-sqlite3
 *
 * 环境隔离（Secure by Default）：
 * - BEECODEAI_ENV 默认 = dev，数据库 = <daemon>/data/beecodeai-dev.db（workdir-local，跨副本隔离）
 * - BEECODEAI_ENV=prod 时数据库 = ~/.beecodeai-v4/beecodeai-v4.db（生产环境需显式 opt-in）
 * - BEECODEAI_DB_PATH 可覆盖路径（测试用），但 dev 环境不允许指向生产默认路径
 *
 * WAL 模式提升并发读性能。
 * 不使用外键约束（应用层保证引用完整性，符合项目规范）。
 * 使用 drizzle-kit 管理迁移，migrate() 在启动时自动执行。
 *
 * 旧库兼容：检测到 agents 表（旧 schema 标志）时，预先把 baseline 标记为已应用，
 * 让 migrate() 按 created_at 时间线跳过 baseline，避免 "table already exists"。
 * 新库则正常执行 baseline 建出全部表。
 *
 * 并发安全：
 * - busy_timeout = 5000：WAL checkpoint 期间等待锁 5 秒，避免 SQLITE_BUSY 立即失败
 * - synchronous = NORMAL：WAL 模式推荐设置，减少磁盘 I/O 同时保持崩溃安全
 * - 健康检查 + 自动重连：每 30 秒检查连接有效性，失败时自动重建连接
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from './schema'

const MIGRATIONS_DIR = join(import.meta.dirname, '../../drizzle')
/** dev 库目录：<daemon>/data/（workdir-local，跨 worktree 隔离） */
const DEV_DATA_DIR = join(import.meta.dirname, '../../data')

export type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>

let db: DrizzleDb | null = null
let lastHealthCheck = 0
const HEALTH_CHECK_INTERVAL = 30_000 // 30 秒

/** 生产库默认路径，用于防呆守卫检查 */
const PROD_DEFAULT_DB = join(homedir(), '.beecodeai-v4', 'beecodeai-v4.db')

/**
 * 解析数据库路径（Secure by Default）
 *
 * 优先级：
 * 1. BEECODEAI_DB_PATH 显式指定（测试/自定义路径）
 * 2. BEECODEAI_ENV=prod → ~/.beecodeai-v4/beecodeai-v4.db（显式 opt-in）
 * 3. 默认（未设置或 dev）→ <daemon>/data/beecodeai-dev.db（workdir-local）
 *
 * 防呆守卫：非 prod 环境若显式指定 DB_PATH 指向生产默认路径，拒绝启动。
 */
export function resolveDbPath(): { dataDir: string; dbPath: string } {
  const envPath = process.env.BEECODEAI_DB_PATH
  const env = (process.env.BEECODEAI_ENV || 'dev').toLowerCase()

  if (envPath) {
    // 防呆守卫：dev 环境下不允许手动指向生产库默认路径
    if (env !== 'prod' && envPath === PROD_DEFAULT_DB) {
      console.error(
        `[database] 拒绝启动: BEECODEAI_ENV=${env} 但 BEECODEAI_DB_PATH 指向生产库 ${PROD_DEFAULT_DB}\n` +
          '  开发环境请用 npm run dev（默认使用 dev 库）\n' +
          '  生产环境请设置 BEECODEAI_ENV=prod（systemd 已自动设置）',
      )
      process.exit(1)
    }
    return { dataDir: dirname(envPath), dbPath: envPath }
  }

  if (env === 'prod') {
    const dataDir = join(homedir(), '.beecodeai-v4')
    return { dataDir, dbPath: join(dataDir, 'beecodeai-v4.db') }
  }
  // 默认 dev → workdir-local data 目录
  return { dataDir: DEV_DATA_DIR, dbPath: join(DEV_DATA_DIR, 'beecodeai-dev.db') }
}

/**
 * 创建并配置 SQLite 连接
 */
function createConnection(): Database.Database {
  const { dataDir, dbPath } = resolveDbPath()
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true })
  }

  const sqlite = new Database(dbPath)

  // WAL 模式：允许并发读取，提升性能
  sqlite.pragma('journal_mode = WAL')

  // busy_timeout：WAL checkpoint 期间等待锁 5 秒，避免 SQLITE_BUSY 立即失败
  // 这是 "disk I/O error" 的直接修复：没有 busy_timeout 时，checkpoint 期间的读写会立即失败
  sqlite.pragma('busy_timeout = 5000')

  // synchronous = NORMAL：WAL 模式推荐设置
  // 比 FULL 更快，同时保持崩溃安全（WAL 本身提供崩溃恢复）
  sqlite.pragma('synchronous = NORMAL')

  // WAL 自动 checkpoint 阈值（默认 1000 页）
  sqlite.pragma('wal_autocheckpoint = 1000')

  return sqlite
}

/**
 * 检查数据库连接是否健康
 */
function isConnectionHealthy(sqlite: Database.Database): boolean {
  try {
    sqlite.prepare('SELECT 1').get()
    return true
  } catch {
    return false
  }
}

/**
 * 初始化数据库 schema 和迁移
 *
 * 流程：
 * 1. 确保 __drizzle_migrations 表存在
 * 2. 旧库兼容：检测到 agents 表（旧 schema 标志）则预先标记 baseline 已应用
 * 3. 跑 migrate()：按 created_at 时间线应用未执行的迁移
 */
function initializeDatabase(sqlite: Database.Database): DrizzleDb {
  const drizzleDb = drizzle({ client: sqlite, schema })

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS __drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)

  markBaselineAppliedForLegacyDb(sqlite)

  migrate(drizzleDb, { migrationsFolder: MIGRATIONS_DIR })

  return drizzleDb
}

/**
 * 旧库兼容：把当前 baseline 标记为已应用，让 migrate() 跳过建表
 *
 * drizzle migrate 按 created_at 时间线判断（不是按 hash）：查表里 created_at 最大的那条，
 * 仅执行 folderMillis（journal entry 的 when）大于它的迁移。
 *
 * 这里插入 baseline 的真实 hash + created_at=baseline.when，使 lastDbMigration.created_at
 * 等于 baseline.when，于是 baseline 的 `when < when` 为 false → 跳过。
 *
 * 新库（无 agents 表）不走此分支，migrate() 会完整执行 baseline。
 * 幂等：hash 已存在则跳过插入。
 */
function markBaselineAppliedForLegacyDb(sqlite: Database.Database): void {
  const hasAgentsTable = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agents'")
    .get()
  if (!hasAgentsTable) return

  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf-8')) as {
    entries: Array<{ tag: string; when: number }>
  }
  const baseline = journal.entries[0]
  const baselineSql = readFileSync(join(MIGRATIONS_DIR, `${baseline.tag}.sql`), 'utf-8')
  const baselineHash = createHash('sha256').update(baselineSql).digest('hex')

  const already = sqlite
    .prepare('SELECT 1 FROM __drizzle_migrations WHERE hash = ? LIMIT 1')
    .get(baselineHash)
  if (already) return

  sqlite
    .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
    .run(baselineHash, baseline.when)
}

/**
 * 获取数据库连接（带健康检查和自动重连）
 *
 * 首次调用时创建连接，后续调用返回缓存的连接。
 * 每 30 秒检查一次连接健康，如果连接损坏则自动重建。
 */
export function getDatabase(): DrizzleDb {
  if (db) {
    const now = Date.now()

    // 定期健康检查
    if (now - lastHealthCheck > HEALTH_CHECK_INTERVAL) {
      lastHealthCheck = now

      if (!isConnectionHealthy(db.$client)) {
        console.warn('[database] Connection unhealthy, reconnecting...')
        try {
          db.$client.close()
        } catch {
          // 忽略关闭错误
        }
        db = null
      }
    }

    if (db) return db
  }

  // 创建新连接
  const sqlite = createConnection()
  db = initializeDatabase(sqlite)
  lastHealthCheck = Date.now()

  return db
}

/**
 * 关闭数据库连接
 */
export function closeDatabase(): void {
  if (db) {
    db.$client.close()
    db = null
  }
}
