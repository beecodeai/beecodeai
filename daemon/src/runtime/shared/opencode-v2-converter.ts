/**
 * OpenCode v2 事件的纯转换：把 v2 事件里的 session/tool/error 信息转成
 * RuntimeMessage 需要的字符串/事实，不持有状态；会话类负责状态机与去重。
 */

import type { EventSubscribeOutput as OpenCodeV2Event } from '@opencode/client'

export type OpenCodeV2SessionEvent = Extract<OpenCodeV2Event, { type: `session.${string}` }>

export interface OpenCodeV2ToolContent {
  type: string
  text?: string
  uri?: string
  name?: string
  mime?: string
}

export interface OpenCodeV2StructuredError {
  type?: string
  message?: string
}

/** 事件 data 里的 sessionID；非 session 事件返回 undefined。 */
export function readOpenCodeV2EventData(event: OpenCodeV2Event): Record<string, unknown> {
  const data = (event as { data?: unknown }).data
  return data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
}

export function readOpenCodeV2SessionId(event: OpenCodeV2Event): string | undefined {
  if (!('data' in event) || event.data === null || typeof event.data !== 'object') return undefined
  const sessionID = (event.data as { sessionID?: unknown }).sessionID
  return typeof sessionID === 'string' && sessionID.length > 0 ? sessionID : undefined
}

/** 工具结果 content 数组 → 纯文本（v1 converter 的 output 等价物）。 */
export function openCodeV2ToolContentText(content: readonly OpenCodeV2ToolContent[]): string {
  const parts: string[] = []
  for (const item of content) {
    if (item.type === 'text' && typeof item.text === 'string' && item.text.length > 0) {
      parts.push(item.text)
    } else if (item.type === 'file') {
      const label = item.name ?? item.uri ?? 'file'
      parts.push(`[file ${label}${item.mime ? ` ${item.mime}` : ''}]`)
    }
  }
  return parts.join('\n')
}

/** 结构化错误 → 可读文本；无可用 message/type 时返回 undefined，由调用方给非空兜底。 */
export function openCodeV2ErrorText(
  error: OpenCodeV2StructuredError | undefined,
): string | undefined {
  if (!error) return undefined
  if (typeof error.message === 'string' && error.message.trim().length > 0) return error.message
  if (typeof error.type === 'string' && error.type.trim().length > 0) return error.type
  return undefined
}

/** 供应商内容审查错误：v2 error.type 形如 provider.content-filter。 */
export function isOpenCodeV2ContentFilterError(
  error: OpenCodeV2StructuredError | undefined,
): boolean {
  return typeof error?.type === 'string' && error.type.toLowerCase().includes('content-filter')
}

/** step/tool 的 finish 字段直接标识内容审查。 */
export function isOpenCodeV2ContentFilterFinish(finish: unknown): boolean {
  return finish === 'content-filter'
}
