import { and, eq, isNotNull, lte, ne } from 'drizzle-orm'
import { markdownLinkText } from './business-shared.js'
import type { CommittedChangePublisher } from './committed-changes.js'
import type { ServerOrm } from './db/database.js'
import { agents, sessions, tasks } from './db/schema.js'
import { triggerRecurringOccurrence } from './recurring-task.js'
import { recordTaskEvent } from './task-events.js'

export const AUTO_FOLLOW_UP_PROMPT =
  '[@{executorName}](mention://agent/{executorId}) 请回顾任务目标、最近进展和未完成事项，继续推进任务。先自己检查、检验：交付不合格、不完整、留下尾巴就是没完成，不要交给 Boss 明显有问题的结果；反思自己的交付，找事情做，把没做好的做好，不要干等，不要每次都回复没用的废话。要证明你的决策是对的、交付的结果是对的、写的代码是对的：研究清楚方案，给推荐决策写到提案，把理由、研究证据、设计依据从用户角度讲清楚，以用户需求和体验为标准做判断，提案要附设计原型、交互效果，让 Boss 能直接看清楚、看明白，不要自己乱写乱拍板。若在等待外部结果，请立即检查并持续跟进；若是协调任务，请检查并推动相关任务。有新的进展或问题就评论汇报，不要只汇报现状后结束，有阻塞请处理或明确上报；若确认已无任何 Agent 可执行的事项、只剩 Boss 处理且交付已按标准自查合格，直接说明「已完成并自查合格」，由 reviewer 核验后关闭自动跟进。'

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
      this.options.intervalMs ?? 30_000,
    )
  }

  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    delete this.timer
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
        if (triggeredId !== null) await this.options.enqueueTask(triggeredId)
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
          const [executor] = await tx
            .select({ name: agents.name })
            .from(agents)
            .where(eq(agents.id, task.executorAgentId))
            .limit(1)
          const executorName = executor?.name ?? `未知 Agent（ID: ${task.executorAgentId}）`
          if (!executor) {
            console.warn(
              JSON.stringify({
                level: 'warn',
                component: 'scheduler',
                kind: 'auto-follow-up-agent-name-missing',
                taskId: id,
                agentId: task.executorAgentId,
              }),
            )
          }
          await recordTaskEvent(
            tx,
            {
              taskId: id,
              type: 'auto_follow_up',
              content: AUTO_FOLLOW_UP_PROMPT.replaceAll(
                '{executorName}',
                markdownLinkText(executorName),
              ).replaceAll('{executorId}', String(task.executorAgentId)),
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
