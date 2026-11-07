import type { ServerOrm } from './db/database.js'
import { convergeComputer, convergeRepoRow, convergeTeam, convergeUser } from './gitea-converge.js'
import { GITEA_SYNC_BUDGET_MS } from './gitea-repo.js'
import {
  claimNextGiteaSync,
  failGiteaSync,
  GITEA_SYNC_POLL_MS,
  type GiteaSyncOutboxRow,
  giteaSyncBackoffMs,
  settleGiteaSync,
} from './gitea-sync-outbox.js'
import type { SecretBox } from './secret-box.js'

const GLOBAL_ERRORS = new Set([
  'gitea_not_configured',
  'gitea_config_incomplete',
  'gitea_unreachable',
  'gitea_service_token_invalid',
  'gitea_org_no_permission',
  'gitea_org_name_taken',
])

type Failure = { code: string; message: string }

function failureOf(error: unknown): Failure {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = String((error as { code?: unknown }).code ?? '')
    if (code.startsWith('gitea_')) {
      const message =
        'message' in error && typeof (error as { message?: unknown }).message === 'string'
          ? String((error as { message: string }).message)
          : 'Gitea 同步失败，请稍后重试。'
      return { code, message }
    }
  }
  console.warn('[gitea] 执行循环未知错误', error)
  return { code: 'gitea_provision_failed', message: 'Gitea 同步失败，请稍后重试。' }
}

/**
 * 单实例串行 worker：一次取一条，成功 CAS 销账，失败退避。
 * 不批量取、不加并发：撤权动作必须排在批量前面，且 200ms 错开依赖串行。
 */
export class GiteaSyncWorker {
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = true
  private current: Promise<void> | null = null

  constructor(
    private readonly orm: ServerOrm,
    private readonly box: SecretBox,
  ) {}

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.schedule(0)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    await this.current
  }

  /** 测试/运维可单步执行一条；返回是否处理了任务。 */
  async runOnce(): Promise<boolean> {
    const row = await claimNextGiteaSync(this.orm)
    if (!row) return false
    await this.process(row)
    return true
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.current = this.tick().finally(() => {
        this.current = null
      })
    }, delayMs)
    this.timer.unref?.()
  }

  private async tick(): Promise<void> {
    if (this.stopped) return
    try {
      const row = await claimNextGiteaSync(this.orm)
      if (!row) {
        this.schedule(GITEA_SYNC_POLL_MS)
        return
      }
      const global = await this.process(row)
      this.schedule(global ? GITEA_SYNC_POLL_MS : 0)
    } catch (error) {
      console.error('[gitea] 执行循环异常', error)
      this.schedule(GITEA_SYNC_POLL_MS)
    }
  }

  private async process(row: GiteaSyncOutboxRow): Promise<boolean> {
    const targetId = Number(row.targetId)
    const deadline = Date.now() + GITEA_SYNC_BUDGET_MS
    try {
      switch (row.targetKind) {
        case 'user':
          await convergeUser(this.orm, this.box, targetId)
          break
        case 'computer':
          await convergeComputer(this.orm, this.box, targetId)
          break
        case 'team':
          await convergeTeam(this.orm, this.box, targetId)
          break
        case 'repo':
          await convergeRepoRow(this.orm, this.box, targetId, deadline)
          break
        default:
          throw new Error(`unknown target kind: ${String(row.targetKind)}`)
      }
      await settleGiteaSync(this.orm, row.targetKind, targetId, Number(row.revision))
      return false
    } catch (error) {
      const failure = failureOf(error)
      const attempts = Number(row.attempts)
      await failGiteaSync(
        this.orm,
        row.targetKind as 'user' | 'computer' | 'team' | 'repo',
        targetId,
        Number(row.revision),
        attempts,
        failure.message,
        Date.now() + giteaSyncBackoffMs(attempts),
      )
      console.warn('[gitea] 收敛失败', {
        kind: row.targetKind,
        targetId,
        code: failure.code,
        attempts,
      })
      return GLOBAL_ERRORS.has(failure.code)
    }
  }
}
