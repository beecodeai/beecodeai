/**
 * MessageProjector — 从已提交的 Messages SQLite 序列投影实时效果。
 *
 * committedThrough 是通知水位，不是消息数据；所有顺序由 SQLite seq 决定。
 */

import { z } from 'zod'
import {
  INPUT_CONSUMED,
  JOB_ACTIVITY_CHANGED,
  LIFECYCLE_CONTENT_TYPE,
  SESSION_TERMINATED,
  SUBAGENT_ACTIVITY_CHANGED,
  TURN_ENDED,
  TURN_STARTED,
} from './control-facts'
import type { NormalizedSessionMessage, SessionMessage } from './message-store/types'

export interface SessionMessageReaderSource {
  listAfter(afterSeq: number, throughSeq: number): SessionMessage[]
  listAfterUnbounded?(afterSeq: number): SessionMessage[]
}

const TurnStartedFactSchema = z
  .object({
    type: z.literal(TURN_STARTED),
    turnId: z.number().int().nonnegative(),
  })
  .strict()

const TurnEndedFactSchema = z
  .object({
    type: z.literal(TURN_ENDED),
    outcome: z.enum(['completed', 'turn-error']),
    // 改名前的历史事实没有 turnId；新写入恒定携带。
    turnId: z.number().int().nonnegative().optional(),
    interrupted: z.boolean().optional(),
    errorMessage: z.string().optional(),
    continuationPrompt: z.string().optional(),
  })
  .strict()

const SessionTerminalFactSchema = z
  .object({
    type: z.literal(SESSION_TERMINATED),
    /** 终态时若仍有在途 turn，标出它的编号（dead 终态来不及收口时使用）。 */
    inFlightTurnId: z.number().int().nonnegative().optional(),
    reason: z.enum(['dead', 'closed']),
    code: z.string().optional(),
    message: z.string().optional(),
    /** 失败终态的触发原因（如 idle_timeout），用于区分平台释放失败与运行期中途崩溃。 */
    closeCause: z.string().optional(),
    /** 资源熔断/停滞诊断文案（additive，Task 43445）；普通 close 不携带。 */
    notice: z.string().optional(),
    workerInstanceId: z.string().optional(),
    cause: z.unknown().optional(),
    closeInfo: z
      .object({
        closeCause: z.string(),
        status: z.string(),
        lastActiveAt: z.number(),
        lastTurnAt: z.number().optional(),
        lastRuntimeOutputAt: z.number(),
      })
      .optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const InputConsumedFactSchema = z
  .object({
    type: z.literal(INPUT_CONSUMED),
    inputId: z.string().min(1),
  })
  .strict()

const SubagentActivityChangedFactSchema = z
  .object({
    type: z.literal(SUBAGENT_ACTIVITY_CHANGED),
    active: z.boolean(),
  })
  .strict()

const JobActivityChangedFactSchema = z
  .object({
    type: z.literal(JOB_ACTIVITY_CHANGED),
    active: z.boolean(),
  })
  .strict()

export const ControlFactSchema = z.discriminatedUnion('type', [
  TurnStartedFactSchema,
  TurnEndedFactSchema,
  SessionTerminalFactSchema,
  InputConsumedFactSchema,
  SubagentActivityChangedFactSchema,
  JobActivityChangedFactSchema,
])

export type TurnStartedFact = z.infer<typeof TurnStartedFactSchema>
export type TurnEndedFact = z.infer<typeof TurnEndedFactSchema>
export type SessionTerminalFact = z.infer<typeof SessionTerminalFactSchema>
export type InputConsumedFact = z.infer<typeof InputConsumedFactSchema>
export type SubagentActivityChangedFact = z.infer<typeof SubagentActivityChangedFactSchema>
export type JobActivityChangedFact = z.infer<typeof JobActivityChangedFactSchema>

export interface ProjectionEffects {
  broadcast(message: NormalizedSessionMessage): void
  onRawActivity(row: SessionMessage): void
  onTurnStarted(fact: TurnStartedFact): void
  onTurnEnded(fact: TurnEndedFact): void
  onTerminal(fact: SessionTerminalFact): void
  onInputConsumed?(fact: InputConsumedFact): void
  onSubagentActivity(fact: SubagentActivityChangedFact): void
  onJobActivity(fact: JobActivityChangedFact): void
  onControlFact?(
    fact:
      | TurnStartedFact
      | TurnEndedFact
      | SessionTerminalFact
      | InputConsumedFact
      | SubagentActivityChangedFact
      | JobActivityChangedFact,
    seq: number,
  ): void
}

export interface MessageProjectorOptions {
  store: SessionMessageReaderSource
  effects: ProjectionEffects
  observedThrough?: number
}

/** One active session owns one in-memory projector and observed watermark. */
export class MessageProjector {
  private readonly store: SessionMessageReaderSource
  private readonly effects: ProjectionEffects
  private _observedThrough: number

  constructor(options: MessageProjectorOptions) {
    this.store = options.store
    this.effects = options.effects
    this._observedThrough = options.observedThrough ?? 0
  }

  get observedThrough(): number {
    return this._observedThrough
  }

  projectRemaining(): void {
    if (!this.store.listAfterUnbounded) {
      throw new Error('message reader does not support unbounded tail queries')
    }
    for (const row of this.store.listAfterUnbounded(this._observedThrough)) {
      this.projectRow(row)
      this._observedThrough = row.seq
    }
  }

  /** Projects `(observedThrough, committedThrough]`; duplicate/reverted watermarks are no-ops. */
  projectThrough(committedThrough: number): void {
    if (!Number.isSafeInteger(committedThrough) || committedThrough < 0) {
      throw new Error(`invalid committedThrough: ${committedThrough}`)
    }
    if (committedThrough <= this._observedThrough) return

    const rows = this.store.listAfter(this._observedThrough, committedThrough)
    for (const row of rows) {
      this.projectRow(row)
      this._observedThrough = row.seq
    }
  }

  private projectRow(row: SessionMessage): void {
    if (row.kind === 'normalized') {
      // 未知 normalized 类型仍然 fail-closed。
      const contentType = row.contentType
      if (
        contentType !== 'sdk_message' &&
        contentType !== 'user_prompt' &&
        contentType !== LIFECYCLE_CONTENT_TYPE
      ) {
        throw new Error(`unknown normalized content type: ${row.contentType}`)
      }
      this.effects.broadcast(row as NormalizedSessionMessage)
      return
    }

    if (row.contentType === 'control_fact') {
      const fact = ControlFactSchema.parse(row.content)
      if (fact.type === TURN_STARTED) {
        this.effects.onTurnStarted(fact)
      } else if (fact.type === TURN_ENDED) {
        this.effects.onTurnEnded(fact)
      } else if (fact.type === INPUT_CONSUMED) {
        this.effects.onInputConsumed?.(fact)
      } else if (fact.type === SUBAGENT_ACTIVITY_CHANGED) {
        this.effects.onSubagentActivity(fact)
      } else if (fact.type === JOB_ACTIVITY_CHANGED) {
        this.effects.onJobActivity(fact)
      } else {
        // 只剩 SessionTerminated；以后新增事实必须先显式分支，禁止落到终态
        this.effects.onTerminal(fact)
      }
      this.effects.onControlFact?.(fact, row.seq)
      return
    }

    // Raw rows are durable facts. Unknown content types remain facts and must not be dropped.
    if (row.contentType !== 'terminal') {
      this.effects.onRawActivity(row)
    }
  }
}
