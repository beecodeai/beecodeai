import type { PoolClient, QueryConfig } from 'pg'
import { databasePool, readyDatabase, type ServerDatabase } from './db/database.js'
import {
  classifyDatabaseError,
  DATABASE_PROBE_BUDGET_MS,
  type DatabaseProbe,
  type HealthLifecycleSnapshot,
} from './health.js'
import { logCatch } from './log-catch.js'
import { provisionInitialOwner } from './owner-provisioning.js'
import type { SecretBox } from './secret-box.js'
import { assertSecretCanaries } from './secret-canary.js'

export interface LifecycleOptions {
  db: ServerDatabase
  secretBox: SecretBox
  /** 建登录凭据（登录码只在内存里生成一次，重试复用同一个）。 */
  initializeBootstrap: () => Promise<void>
  /** 两段都完成时回调一次；服务端用它启动那些「ready 之后才该跑」的后台循环。 */
  onReady: () => void
}

/**
 * 服务端就绪机。
 *
 * 设计要点：
 * - **请求驱动**：没有定时器、没有退避矩阵。每次 health 调一次 ensureReady()，失败就清掉
 *   in-flight，下一次请求重来。没有请求时不会主动恢复——这是「不要定时器」的接受结果。
 * - **两段独立**：数据库段（连接 / 版本 / 迁移 / canary）与初始化段（登录凭据 / 预创建管理员）
 *   各有完成标志与错误码，一段失败不会把另一段的进度清掉，也不会互相冒充。
 * - **单飞**：同一时刻只有一次 ensureReady 在跑；health 只观察标志，等它自己结束，不阻塞请求。
 */
export class ServerLifecycle {
  private databaseReady = false
  private bootstrapReady = false
  private databaseError: 'migration_failed' | 'canary_failed' | null = null
  private bootstrapError: 'bootstrap_failed' | null = null
  private inFlight: Promise<void> | null = null
  private readyNotified = false

  constructor(private readonly options: LifecycleOptions) {}

  snapshot(): HealthLifecycleSnapshot {
    return {
      databaseReady: this.databaseReady,
      bootstrapReady: this.bootstrapReady,
      databaseError: this.databaseError,
      bootstrapError: this.bootstrapError,
    }
  }

  /** 发起或复用一次就绪流程；永远不抛，失败只记账，等下一次请求重试。 */
  ensureReady(): void {
    if (this.databaseReady && this.bootstrapReady) {
      this.notifyReady()
      return
    }
    if (this.inFlight) return
    // 这里必须自己兜底：ensureReady 是 fire-and-forget 的，任何漏出的 rejection 都会走到
    // index.ts 的 unhandledRejection → exit(1)，正是这次要消灭的那条路径。
    this.inFlight = this.run()
      .catch((error: unknown) => logCatch('lifecycle.ensureReady', error))
      .finally(() => {
        this.inFlight = null
      })
  }

  private async run(): Promise<void> {
    if (!this.databaseReady && !(await this.prepareDatabase())) return
    if (!this.bootstrapReady && !(await this.prepareBootstrap())) return
    this.notifyReady()
  }

  private async prepareDatabase(): Promise<boolean> {
    try {
      await readyDatabase(this.options.db)
    } catch (error) {
      this.databaseError = 'migration_failed'
      logCatch('lifecycle.database', error)
      return false
    }
    try {
      // 密文健康检查：每张涉及表取一个密文深解，错钥/坏密文在这里失败。
      // 放在迁移之后：表还没建起来时它查不到东西，先跑会误报。
      await assertSecretCanaries(this.options.db.orm, this.options.secretBox)
    } catch (error) {
      this.databaseError = 'canary_failed'
      logCatch('lifecycle.canary', error)
      return false
    }
    this.databaseReady = true
    this.databaseError = null
    return true
  }

  private async prepareBootstrap(): Promise<boolean> {
    try {
      await this.options.initializeBootstrap()
      // 新装预创建：管理员（无密码）+ 默认团队 + 临时目录 + 管理员电脑。
      await provisionInitialOwner(this.options.db.orm, Date.now())
      this.bootstrapReady = true
      this.bootstrapError = null
      return true
    } catch (error) {
      this.bootstrapError = 'bootstrap_failed'
      logCatch('lifecycle.bootstrap', error)
      return false
    }
  }

  private notifyReady(): void {
    if (this.readyNotified || !this.databaseReady || !this.bootstrapReady) return
    this.readyNotified = true
    try {
      this.options.onReady()
    } catch (error) {
      logCatch('lifecycle.onready', error)
    }
  }

  /**
   * 本次请求的数据库探测：select 1，受 budgetMs 约束。不缓存结果——缓存就是第二套真源。
   * 连接与查询都用同一个池；超时时把连接销毁（半开连接还回池会让下一个请求再挂一次）。
   */
  async probe(budgetMs = DATABASE_PROBE_BUDGET_MS): Promise<DatabaseProbe> {
    const startedAt = Date.now()
    const deadline = startedAt + budgetMs
    let client: PoolClient | null = null
    try {
      client = await this.connectWithin(deadline)
      if (!client) return { connected: false, latencyMs: null, error: 'timeout' }
      const remaining = Math.max(1, deadline - Date.now())
      // pg 运行时支持按查询设 query_timeout（client.js 读 config.query_timeout），但它的
      // QueryConfig 类型没声明这个字段，所以这里显式补上类型。
      await client.query({ text: 'select 1', query_timeout: remaining } as QueryConfig & {
        query_timeout: number
      })
      return { connected: true, latencyMs: Date.now() - startedAt, error: null }
    } catch (error) {
      if (client) {
        client.release(error instanceof Error ? error : new Error(String(error)))
        client = null
      }
      return { connected: false, latencyMs: null, error: classifyDatabaseError(error) }
    } finally {
      client?.release()
    }
  }

  private connectWithin(deadline: number): Promise<PoolClient | null> {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return Promise.resolve(null)
    const pool = databasePool(this.options.db)
    return new Promise<PoolClient | null>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve(null)
      }, remaining)
      timer.unref?.()
      pool.connect().then(
        (client) => {
          if (settled) {
            // 预算已经用光：连接来晚了，直接还回池，别让它挂在外面。
            client.release()
            return
          }
          settled = true
          clearTimeout(timer)
          resolve(client)
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  }
}
