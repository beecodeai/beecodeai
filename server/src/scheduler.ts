import { and, eq, isNotNull, lte, ne } from 'drizzle-orm'
import type { CommittedChangePublisher } from './committed-changes.js'
import type { ServerOrm } from './db/database.js'
import { sessions, tasks } from './db/schema.js'
import { triggerRecurringOccurrence } from './recurring-task.js'
import { recordTaskEvent } from './task-events.js'
import { workflowStageLabel } from './workflow-labels.js'

/** 重复任务与自动跟进的扫描间隔。固定值：没有按部署调整的场景，写常量。 */
export const SCHEDULER_INTERVAL_MS = 30_000

const AUTO_FOLLOW_UP_INTRO =
  '请执行者按系统提示词的要求和标准向用户完整呈报进展或阻塞，并继续推进任务。'

const AUTO_FOLLOW_UP_CHECK =
  '若你判断自己没有任何可继续推进的事，请先自查核实一遍：确认自己的交付合格、呈报内容合格、确实没有还能做的事，只剩负责人处理；'

const AUTO_FOLLOW_UP_STAGE_ACTIONS = {
  discussing: '那就提交提案。',
  developing: '实施完成就提交验收，无法实施就提案回讨论。',
  acceptance: '用户的评论处理完或交付有更新，就重新提交验收。',
} as const

type AutoFollowUpStage = keyof typeof AUTO_FOLLOW_UP_STAGE_ACTIONS

function autoFollowUpStage(stage: string): AutoFollowUpStage {
  switch (stage) {
    case 'developing':
    case 'acceptance':
      return stage
    default:
      return 'discussing'
  }
}

/**
 * 自动跟进按当前阶段给动作：触发/暂停/恢复规则三阶段一致，只换「现在该做什么」。
 * 阶段取自调用方事务里已锁读的 task.workflowStage；done 不触发，旧 reviewing 按讨论兜底。
 */
export function autoFollowUpPrompt(stage: string): string {
  const key = autoFollowUpStage(stage)
  return `${AUTO_FOLLOW_UP_INTRO}当前是${workflowStageLabel(key)}阶段，${AUTO_FOLLOW_UP_CHECK}${AUTO_FOLLOW_UP_STAGE_ACTIONS[key]}`
}

export interface SchedulerOptions {
  now?: () => number
  wakeTask: (taskId: number) => void | Promise<void>
  enqueueTask: (taskId: number) => void | Promise<void>
  autoFollowUpMs: number
  intervalMs?: number
  committedChanges: CommittedChangePublisher
}

export class Scheduler {
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private running?: Promise<void>

  constructor(
    private readonly db: ServerOrm,
    private readonly options: SchedulerOptions,
  ) {}

  start() {
    if (this.timer || this.stopped) return
    void this.tick().catch((error) => this.logTickError(error))
    this.timer = setInterval(
      () => void this.tick().catch((error) => this.logTickError(error)),
      this.options.intervalMs ?? SCHEDULER_INTERVAL_MS,
    )
  }

  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    delete this.timer
    // tick 的错误已在 start() / setInterval 处由 logTickError 记录，这里只是等它结束。
    await this.running?.catch(() => undefined)
  }

  tick(): Promise<void> {
    if (this.running || this.stopped) return Promise.resolve()
    const running = this.runTick().finally(() => {
      if (this.running === running) delete this.running
    })
    this.running = running
    return running
  }

  private async runTick() {
    await this.recurring()
    await this.autoFollowUp()
  }

  private async recurring() {
    const now = this.now()
    const candidates = await this.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.status, 'open'),
          eq(tasks.isRecurring, true),
          isNotNull(tasks.nextRunAt),
          lte(tasks.nextRunAt, now),
        ),
      )
    for (const { id } of candidates) {
      try {
        const triggeredId = await this.options.committedChanges.transaction(
          this.db,
          (tx, changes) =>
            triggerRecurringOccurrence(tx, changes, id, now, {
              type: 'system',
              id: null,
              taskId: null,
            }),
        )
        if (triggeredId !== null) {
          // 滚动会关闭源实例；它的会话已被 planner 置为 ended，必须一起入队才能下发 stop。
          if (triggeredId !== id) await this.options.enqueueTask(id)
          await this.options.enqueueTask(triggeredId)
        }
      } catch (error) {
        console.error(
          JSON.stringify({
            level: 'error',
            component: 'scheduler',
            kind: 'recurring',
            taskId: id,
            error: String(error),
          }),
        )
      }
    }
  }

  private async autoFollowUp() {
    const now = this.now()
    const cutoff = now - this.options.autoFollowUpMs
    const candidates = await this.db
      .selectDistinct({ id: tasks.id })
      .from(tasks)
      .innerJoin(
        sessions,
        and(
          eq(sessions.taskId, tasks.id),
          eq(sessions.agentId, tasks.executorAgentId),
          eq(sessions.desiredState, 'active'),
        ),
      )
      .where(
        and(
          eq(tasks.status, 'open'),
          ne(tasks.workflowStage, 'done'),
          eq(tasks.autoFollowUpEnabled, true),
          isNotNull(tasks.executorAgentId),
          isNotNull(tasks.autoFollowUpLastActivityAt),
          lte(tasks.autoFollowUpLastActivityAt, cutoff),
        ),
      )
    for (const { id } of candidates) {
      const emitted = await this.options.committedChanges.transaction(
        this.db,
        async (tx, changes) => {
          const [task] = await tx.select().from(tasks).where(eq(tasks.id, id)).for('update')
          if (
            task?.status !== 'open' ||
            task.workflowStage === 'done' ||
            !task.autoFollowUpEnabled ||
            !task.executorAgentId ||
            !task.autoFollowUpLastActivityAt ||
            task.autoFollowUpLastActivityAt > cutoff
          )
            return false
          const [active] = await tx
            .select({ id: sessions.id })
            .from(sessions)
            .where(
              and(
                eq(sessions.taskId, id),
                eq(sessions.agentId, task.executorAgentId),
                eq(sessions.desiredState, 'active'),
              ),
            )
            .limit(1)
          if (!active) return false
          await recordTaskEvent(
            tx,
            {
              taskId: id,
              type: 'auto_follow_up',
              content: autoFollowUpPrompt(task.workflowStage),
              at: now,
            },
            changes,
          )
          return true
        },
      )
      if (emitted) await this.options.wakeTask(id)
    }
  }

  private logTickError(error: unknown) {
    console.error(
      JSON.stringify({
        level: 'error',
        component: 'scheduler',
        kind: 'tick',
        error: String(error),
      }),
    )
  }

  private now() {
    return this.options.now?.() ?? Date.now()
  }
}
