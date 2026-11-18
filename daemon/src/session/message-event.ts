/**
 * HTTP/SSE representation of one Message Store event.
 *
 * control fact 的投影是**显式列举 + fail-closed**：只有已知的生命周期事实才会变成 client 事件，
 * 未知 fact 类型一律不投影（丢弃 + 有界 warning），不允许再出现
 * 「除某一种之外的一切 fact 都当终态」这类兜底（见任务 43414 / #43252）。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { BufferEvent, SequencedEvent } from './buffer'
import {
  INPUT_CONSUMED,
  JOB_ACTIVITY_CHANGED,
  SESSION_TERMINATED,
  SUBAGENT_ACTIVITY_CHANGED,
  TURN_ENDED,
  TURN_STARTED,
} from './control-facts'

export type SessionMessageEvent =
  | { sessionId: number; seq: number; timestamp?: number; type: 'SDKMessage'; data: SDKMessage }
  | {
      sessionId: number
      seq: number
      timestamp?: number
      type: 'SessionTerminated'
      data: {
        reason: 'dead' | 'closed'
        closeCause?: string
        notice?: string
        error?: { code: string; message: string }
      }
    }
  | {
      sessionId: number
      seq: number
      timestamp?: number
      type: typeof TURN_STARTED
      data: import('./message-projector').TurnStartedFact
    }
  | {
      sessionId: number
      seq: number
      timestamp?: number
      type: typeof TURN_ENDED
      data: import('./message-projector').TurnEndedFact
    }
  | {
      sessionId: number
      seq: number
      timestamp?: number
      type: typeof SUBAGENT_ACTIVITY_CHANGED
      data: import('./message-projector').SubagentActivityChangedFact
    }
  | {
      sessionId: number
      seq: number
      timestamp?: number
      type: 'UserPrompt'
      data: { text: string }
    }

export function bufferEventToSessionMessageEvent(
  event: BufferEvent,
  sessionId: number,
  seq: number,
  timestamp?: number,
): SessionMessageEvent | null {
  const base = { sessionId, seq, ...(timestamp === undefined ? {} : { timestamp }) }
  switch (event.kind) {
    case 'sdk':
      return { ...base, type: 'SDKMessage', data: event.data }
    case 'terminal':
      return {
        ...base,
        type: 'SessionTerminated',
        data: {
          reason: event.reason,
          ...(event.closeCause === undefined ? {} : { closeCause: event.closeCause }),
          ...(event.notice === undefined ? {} : { notice: event.notice }),
          ...(event.error
            ? {
                error: { code: event.error.code, message: event.error.message },
              }
            : {}),
        },
      }
    case 'control_fact': {
      const fact = event.data as { type?: unknown }
      const contentType = fact.type
      if (contentType === TURN_STARTED) return { ...base, type: TURN_STARTED, data: fact as never }
      if (contentType === TURN_ENDED) return { ...base, type: TURN_ENDED, data: fact as never }
      // 终态事实不单独投影：客户端终态事件只由 normalized 行派生（同一字符串、同一事件名）。
      if (contentType === SESSION_TERMINATED) return null
      // 子代理活跃性要进会话时间线（用户可见「子代理开始/结束」）。
      if (contentType === SUBAGENT_ACTIVITY_CHANGED)
        return { ...base, type: SUBAGENT_ACTIVITY_CHANGED, data: fact as never }
      // 消费回执是内部事实，不投影成 client 事件（也不告警）。
      if (contentType === INPUT_CONSUMED) return null
      // 后台命令活跃性只驱动会话状态，不进会话时间线（内部事实，不告警）。
      if (contentType === JOB_ACTIVITY_CHANGED) return null
      warnUnknownControlFact(fact.type)
      return null
    }
    case 'user_prompt':
      if (typeof event.data.text !== 'string') throw new TypeError('Invalid user_prompt event')
      return { ...base, type: 'UserPrompt', data: event.data }
  }
}

export function sequencedEventToSessionMessageEvent(
  event: SequencedEvent,
): SessionMessageEvent | null {
  return bufferEventToSessionMessageEvent(event.event, event.sessionId, event.seq, event.timestamp)
}

const warnedControlFactTypes = new Set<string>()

/** 未知 control fact 类型只警告一次，且绝不投影成终态事件。 */
function warnUnknownControlFact(type: unknown): void {
  const key = typeof type === 'string' ? type : '<unparsable>'
  if (warnedControlFactTypes.has(key)) return
  warnedControlFactTypes.add(key)
  console.warn(`[session-message-event] ignoring unknown control_fact type: ${key}`)
}
