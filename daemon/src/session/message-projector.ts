/**
 * MessageProjector — 从已提交的 Messages SQLite 序列投影实时效果。
 *
 * committedThrough 是通知水位，不是消息数据；所有顺序由 SQLite seq 决定。
 */

import { z } from 'zod'
import type { NormalizedSessionMessage, SessionMessage } from './message-store/types'

export interface SessionMessageReaderSource {
  listAfter(afterSeq: number, throughSeq: number): SessionMessage[]
  listAfterUnbounded?(afterSeq: number): SessionMessage[]
}

const TurnEndedFactSchema = z
  .object({
    type: z.literal('turn-ended'),
    outcome: z.enum(['completed', 'turn-error']),
    interrupted: z.boolean().optional(),
    errorMessage: z.string().optional(),
    continuationPrompt: z.string().optional(),
  })
  .strict()

const SessionTerminalFactSchema = z
  .object({
    type: z.literal('session-terminal'),
    reason: z.enum(['dead', 'closed']),
    code: z.string().optional(),
    message: z.string().optional(),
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

export const ControlFactSchema = z.discriminatedUnion('type', [
  TurnEndedFactSchema,
  SessionTerminalFactSchema,
])

export type TurnEndedFact = z.infer<typeof TurnEndedFactSchema>
export type SessionTerminalFact = z.infer<typeof SessionTerminalFactSchema>

export interface ProjectionEffects {
  broadcast(message: NormalizedSessionMessage): void
  onRawActivity(row: SessionMessage): void
  onTurnEnded(fact: TurnEndedFact): void
  onTerminal(fact: SessionTerminalFact): void
  onControlFact?(fact: TurnEndedFact | SessionTerminalFact, seq: number): void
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
      if (
        row.contentType !== 'sdk_message' &&
        row.contentType !== 'user_prompt' &&
        row.contentType !== 'session_terminated'
      ) {
        throw new Error(`unknown normalized content type: ${row.contentType}`)
      }
      this.effects.broadcast(row as NormalizedSessionMessage)
      return
    }

    if (row.contentType === 'control_fact') {
      const fact = ControlFactSchema.parse(row.content)
      if (fact.type === 'turn-ended') {
        this.effects.onTurnEnded(fact)
      } else {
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
