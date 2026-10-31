/**
 * Chat 状态机入口 — V4 flat block 模型 + seq-based stable IDs
 */

import type { SDKMessage } from '@/lib/schemas/messages.js'
import { errorText } from '@/lib/sdk'
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
import { handleAssistantMessage } from './handlers/assistant-handler.js'
import { handleResultMessage } from './handlers/result-handler.js'
import { handleSystemMessage } from './handlers/system-handler.js'
import { handleToolProgress } from './handlers/tool-handler.js'
import { handleUserMessage } from './handlers/user-handler.js'
import { handleUserPrompt } from './handlers/user-prompt-handler.js'

type EventHandler = (
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
) => void

function handleSessionTerminated(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const data = msg.data as
    | {
        reason?: string
        closeCause?: string
        notice?: string
        error?: { code: string; message: string }
      }
    | undefined
  const reason = data?.reason ?? 'closed'
  const err = data?.error
  const notice =
    typeof data?.notice === 'string' && data.notice.length > 0 ? data.notice : undefined
  const noticeHeadline = notice?.split('\n')[0]?.trim()
  const headline =
    noticeHeadline ||
    (reason === 'dead'
      ? err
        ? `运行实例异常终止 · ${errorText(err)}`
        : '运行实例异常终止'
      : data?.closeCause === 'idle_timeout'
        ? '运行实例因空闲已释放，后续消息会自动恢复'
        : data?.closeCause === 'interrupted'
          ? '运行实例已释放，后续消息会自动恢复'
          : '运行实例已结束')
  const seq = msg._seq as number | undefined
  session.blocks.push({
    type: 'system',
    id: `sys:${seq!}`,
    variant: notice ? 'warning' : reason === 'dead' ? 'error' : 'info',
    headline,
    detail: notice ?? JSON.stringify(msg, null, 2),
  })
}

function handleUnknown(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const msgType = (msg.type as string) || 'unknown'
  const seq = msg._seq as number | undefined
  session.blocks.push({
    type: 'system',
    id: `sys:${seq!}`,
    variant: 'info',
    headline: `${msgType}${msg.subtype ? `/${msg.subtype}` : ''}`,
    detail: JSON.stringify(msg, null, 2),
  })
}

function handleTurnEnded(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const interrupted = msg.interrupted === true
  const outcome = msg.outcome
  const headline = interrupted
    ? '本轮已中断'
    : outcome === 'turn-error'
      ? '本轮执行失败'
      : '本轮已完成'
  const seq = msg._seq as number | undefined
  session.blocks.push({
    type: 'system',
    id: `sys:${seq!}`,
    variant: outcome === 'turn-error' ? 'error' : interrupted ? 'warning' : 'info',
    headline,
    detail: JSON.stringify(msg, null, 2),
  })
}

function handleSubagentActivity(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const active = msg.active === true
  const seq = msg._seq as number | undefined
  session.blocks.push({
    type: 'system',
    id: `sys:${seq!}`,
    variant: 'info',
    headline: active ? '后台子代理开始运行' : '后台子代理已结束',
    detail: JSON.stringify(msg, null, 2),
  })
}

const eventHandlers: Record<string, EventHandler> = {
  user_prompt: handleUserPrompt as EventHandler,
  user: handleUserMessage,
  assistant: handleAssistantMessage,
  result: handleResultMessage,
  system: handleSystemMessage,
  tool_progress: handleToolProgress,
  SessionTerminated: handleSessionTerminated,
  'turn-ended': handleTurnEnded,
  'subagent-activity': handleSubagentActivity,
}

export function applyEvent(
  msg: SDKMessage | Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  const type = (msg as { type: string }).type
  // 流式增量已不再支持：当前 runtime 不产出（includePartialMessages=false）。
  // 历史会话残留的 stream_event 直接忽略，最终 assistant 消息仍会完整渲染。
  if (type === 'stream_event') return
  const handler = eventHandlers[type] ?? handleUnknown
  const before = session.blocks.length
  handler(msg as Record<string, unknown>, session, ctx)
  const occurredAt = (msg as Record<string, unknown>)._timestamp
  if (typeof occurredAt === 'number') {
    for (let index = before; index < session.blocks.length; index += 1) {
      session.blocks[index].occurredAt = occurredAt
    }
  }
}

export function buildStateFromEvents(messages: SDKMessage[]): SessionData {
  const session = createInitialSessionData(null)
  const ctx = createInitialSMContext()
  for (const msg of messages) applyEvent(msg, session, ctx)
  return session
}
