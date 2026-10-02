import { sql } from 'drizzle-orm'
import { AUDIT_RETENTION_DAYS } from './audit.js'
import type { ServerOrm } from './db/database.js'

/** 清理间隔固定 1 小时；不随部署变化，不做 env 配置面。 */
export const AUDIT_RETENTION_INTERVAL_MS = 60 * 60 * 1000
/** 单批删除行数：避免一次大 DELETE 长锁。 */
export const AUDIT_RETENTION_BATCH_SIZE = 5000
/** 单 tick 最多处理批数（≤10 万行/tick），防止一个 tick 长时间占用连接。 */
export const AUDIT_RETENTION_MAX_BATCHES_PER_TICK = 20

interface AuditRetentionOptions {
  now?: () => number
  intervalMs?: number
  batchSize?: number
  retentionDays?: number
  maxBatchesPerTick?: number
}

/**
 * 审计保留清理：独立 loop，按 createdAt < now - 365d 分批删除。
 * 独立于任务清理、设备在线状态与 SearchService；now 可注入，便于假时钟测试。
 */
export class AuditRetention {
  private readonly now: () => number
  private readonly intervalMs: number
  private readonly batchSize: number
  private readonly retentionDays: number
  private readonly maxBatchesPerTick: number
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false

  constructor(
    private readonly orm: ServerOrm,
    options: AuditRetentionOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.intervalMs = options.intervalMs ?? AUDIT_RETENTION_INTERVAL_MS
    this.batchSize = options.batchSize ?? AUDIT_RETENTION_BATCH_SIZE
    this.retentionDays = options.retentionDays ?? AUDIT_RETENTION_DAYS
    this.maxBatchesPerTick = options.maxBatchesPerTick ?? AUDIT_RETENTION_MAX_BATCHES_PER_TICK
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick().catch((error) => {
        console.error('[audit-retention] tick failed', error)
      })
    }, this.intervalMs)
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** 删除 createdAt < now - retentionDays 的记录；返回本轮删除行数。 */
  async tick(): Promise<number> {
    if (this.running) return 0
    this.running = true
    try {
      const cutoff = this.now() - this.retentionDays * 24 * 60 * 60 * 1000
      let deleted = 0
      for (let batch = 0; batch < this.maxBatchesPerTick; batch += 1) {
        const count = await this.deleteBatch(cutoff)
        deleted += count
        if (count < this.batchSize) break
      }
      return deleted
    } finally {
      this.running = false
    }
  }

  private async deleteBatch(cutoff: number): Promise<number> {
    const result = await this.orm.execute(sql`
      DELETE FROM "auditEvents"
      WHERE "id" IN (
        SELECT "id" FROM "auditEvents"
        WHERE "createdAt" < ${cutoff}
        ORDER BY "createdAt", "id"
        LIMIT ${this.batchSize}
      )
    `)
    return result.rowCount ?? 0
  }
}
