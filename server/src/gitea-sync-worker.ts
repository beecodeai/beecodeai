import type { ServerOrm } from './db/database.js'
import { isGiteaConfigured, readGiteaOrgConfig } from './gitea-config.js'
import { convergeComputer, convergeUser } from './gitea-converge.js'
import { convergeRepoNow, convergeTeamNow } from './gitea-converge-runner.js'
import { GITEA_SYNC_BUDGET_MS, GiteaRepoError } from './gitea-repo.js'
import {
  claimNextGiteaSync,
  failGiteaSync,
  GITEA_SYNC_POLL_MS,
  GITEA_SYNC_UNCONFIGURED_POLL_MS,
  type GiteaSyncOutboxRow,
  giteaSyncBackoffMs,
  settleGiteaSync,
} from './gitea-sync-outbox.js'
import { logCatch } from './log-catch.js'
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
  /** 跑动中被 wake：本轮结束后立刻续排，保证配置变更不被这一轮的 5 分钟档吞掉。 */
  private kicked = false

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

  /** 配置变更后立即按新配置调度：未配置的 5 分钟档可以马上切回 10 秒档。 */
  wake(): void {
    if (this.stopped) return
    if (this.current) {
      this.kicked = true
      return
    }
    this.schedule(0)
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
    const delay = this.kicked ? 0 : delayMs
    this.kicked = false
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.current = this.tick().finally(() => {
        this.current = null
      })
    }, delay)
    this.timer.unref?.()
  }

  private async tick(): Promise<void> {
    if (this.stopped) return
    let configured: boolean
    try {
      configured = isGiteaConfigured(await readGiteaOrgConfig(this.orm, this.box))
    } catch (error) {
      // 读不到配置（库不可用/解密失败）不等于未配置：不 claim、不写、不告警，稍后重试。
      logCatch('gitea.worker.config', error, 'debug')
      this.schedule(GITEA_SYNC_POLL_MS)
      return
    }
    if (!configured) {
      // 未配置时不处理登记行：不 claim 就不会写 attempts/lastError，也不打收敛失败告警。
      // 行按 (kind, id) 唯一、上限是实体数；配置好之后由 wake() 立即切回 10 秒档消费。
      this.schedule(GITEA_SYNC_UNCONFIGURED_POLL_MS)
      return
    }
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
        case 'team': {
          const teamResult = await convergeTeamNow(this.orm, this.box, targetId, {
            deadline,
            createTeam: true,
          })
          if (teamResult.error)
            throw new GiteaRepoError(teamResult.error.code, teamResult.error.message)
          break
        }
        case 'repo': {
          const repoResult = await convergeRepoNow(this.orm, this.box, targetId, { deadline })
          if (repoResult.errorCode)
            throw new GiteaRepoError(
              repoResult.errorCode,
              repoResult.errorMessage ?? 'Gitea 同步失败，请稍后重试。',
            )
          break
        }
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
