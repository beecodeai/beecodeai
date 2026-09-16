/**
 * normalized-message-event — 已提交消息到实时流事件的唯一投影。
 *
 * 实时广播和 store replay 都必须调用本模块，避免两条路径的类型映射漂移。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SequencedEvent } from './buffer'
import { canonicalLifecycleName, LIFECYCLE_CONTENT_TYPE } from './control-facts'
import type { NormalizedSessionMessage } from './message-store/types'

function objectContent(content: unknown, contentType: string): Record<string, unknown> {
  if (content === null || typeof content !== 'object' || Array.isArray(content)) {
    throw new TypeError(`Invalid ${contentType} normalized content`)
  }
  return content as Record<string, unknown>
}

function terminalEvent(message: NormalizedSessionMessage): SequencedEvent['event'] {
  const content = objectContent(message.content, message.contentType)
  const reason = content.reason
  if (reason !== 'dead' && reason !== 'closed') {
    throw new TypeError('Invalid session_terminated reason')
  }

  const code = content.code
  const errorMessage = content.message
  const closeCause = content.closeCause
  const notice = content.notice
  if (closeCause !== undefined && typeof closeCause !== 'string') {
    throw new TypeError('Invalid session_terminated closeCause')
  }
  if (notice !== undefined && typeof notice !== 'string') {
    throw new TypeError('Invalid session_terminated notice')
  }
  if (code === undefined && errorMessage === undefined) {
    return {
      kind: 'terminal',
      reason,
      sessionId: message.sessionId,
      ...(closeCause === undefined ? {} : { closeCause }),
      ...(notice === undefined ? {} : { notice }),
    }
  }
  if (typeof code !== 'string' || typeof errorMessage !== 'string') {
    throw new TypeError('Invalid session_terminated error')
  }
  return {
    kind: 'terminal',
    reason,
    sessionId: message.sessionId,
    ...(closeCause === undefined ? {} : { closeCause }),
    ...(notice === undefined ? {} : { notice }),
    error: { code, message: errorMessage },
  }
}

/** 将已提交的 normalized store 行转换为可发送的带序号事件。 */
export function normalizedSessionMessageToSequencedEvent(
  message: NormalizedSessionMessage,
): SequencedEvent {
  let event: SequencedEvent['event']

  // 历史 store 的改名前行按当前名字投影（读取容错只在这个入口）。
  const contentType: string = canonicalLifecycleName(message.contentType) as string
  switch (contentType) {
    case 'sdk_message':
      event = { kind: 'sdk', data: message.content as SDKMessage }
      break
    case 'user_prompt': {
      const content = objectContent(message.content, message.contentType)
      if (typeof content.text !== 'string') {
        throw new TypeError('Invalid user_prompt normalized content')
      }
      event = { kind: 'user_prompt', data: { text: content.text } }
      break
    }
    case LIFECYCLE_CONTENT_TYPE:
      event = terminalEvent(message)
      break
    default:
      throw new Error(`Unsupported normalized content type: ${contentType}`)
  }

  return {
    seq: message.seq,
    sessionId: message.sessionId,
    timestamp: message.createdAt,
    event,
  }
}
