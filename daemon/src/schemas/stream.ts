/**
 * StreamEvent — WebSocket 流式推送的 discriminated union (v4.2)
 *
 * v4.2 改动:
 * - 删除 End 事件，turn 边界由 SDK result message 标识。
 * - 新增 SessionTerminated 事件，session 一辈子最多一帧（dead/closed）。
 * - 删除 Callback 事件（SDKCallback, SDKCallbackResolve），SDK 配置 bypassPermissions。
 *
 * 每个事件都携带 sessionId + seq，实现自包含（self-contained）：
 * 消费者可直接从事件获取流标识和位置，无需依赖帧级别或回调参数传递。
 *
 * 类型与 schema 并行：
 * - TS type 保留手写形式，data 字段精度（SDKMessage 等）来自源类型。
 * - zod schema 用于 daemon 边界自校验（捕获自构造 bug），SDK 透传部分用 z.unknown()。
 */

import { z } from 'zod'
import type { SDKMessage } from './messages'

// ─── Base ────────────────────────────────────────────────────────────

export type StreamEventBase = {
  sessionId: string
  seq: number
}

const StreamEventBaseFields = {
  sessionId: z.string(),
  seq: z.number(),
}

// ─── SDKMessage 事件 ─────────────────────────────────────────────────

export type StreamEventSDKMessage = StreamEventBase & {
  type: 'SDKMessage'
  data: SDKMessage
}

export const StreamEventSDKMessageSchema = z.object({
  ...StreamEventBaseFields,
  type: z.literal('SDKMessage'),
  data: z.unknown(), // SDK 透传，不深校
})

// ─── SessionTerminated 事件 ─────────────────────────────────────────

export type SessionTerminatedReason = 'dead' | 'closed'

export interface SessionTerminatedError {
  code: string
  message: string
}

export type StreamEventSessionTerminated = StreamEventBase & {
  type: 'SessionTerminated'
  data: {
    reason: SessionTerminatedReason
    error?: SessionTerminatedError
  }
}

export const SessionTerminatedErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
})

export const StreamEventSessionTerminatedDataSchema = z.object({
  reason: z.enum(['dead', 'closed']),
  error: SessionTerminatedErrorSchema.optional(),
})

export const StreamEventSessionTerminatedSchema = z.object({
  ...StreamEventBaseFields,
  type: z.literal('SessionTerminated'),
  data: StreamEventSessionTerminatedDataSchema,
})

// ─── UserPrompt 事件 ─────────────────────────────────────────────────

export type StreamEventUserPrompt = StreamEventBase & {
  type: 'UserPrompt'
  data: { text: string }
}

export const StreamEventUserPromptSchema = z.object({
  ...StreamEventBaseFields,
  type: z.literal('UserPrompt'),
  data: z.object({ text: z.string() }),
})

// ─── Union ──────────────────────────────────────────────────────────

export type StreamEvent =
  | StreamEventSDKMessage
  | StreamEventSessionTerminated
  | StreamEventUserPrompt

export const StreamEventSchema = z.discriminatedUnion('type', [
  StreamEventSDKMessageSchema,
  StreamEventSessionTerminatedSchema,
  StreamEventUserPromptSchema,
])
