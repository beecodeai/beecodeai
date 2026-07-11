/**
 * Wire inbound frame schemas — WebSocket stream control frames (v4.3)
 *
 * v4.3:
 * - 新增 subscribe-task / unsubscribe-task 帧用于 per-task 订阅 Task Events
 * - GlobalStreamEvent 拆分为 3 种全局通知：task.created / session.created / session.updated
 * - task-event 帧从「全局广播」改为「per-task 推送」
 *
 * v4.2:
 * - subscribe / unsubscribe 走 RPC 风格，client 生成 requestId，daemon 原样回带。
 * - ping 仍为单帧型（心跳不需要匹配）。
 *
 * WS 帧不走 RPC dispatcher，handler 内部使用 safeParse + 静默忽略，
 * 不抛 RpcError（保留原有行为）。
 */

import { z } from 'zod'

export const SubscribeFrameSchema = z.object({
  type: z.literal('subscribe'),
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  /** 客户端最后收到的 seq（默认 0），daemon replay seq > lastSeq 的 normalized 行 */
  lastSeq: z.number().optional().default(0),
})
export type SubscribeFrame = z.infer<typeof SubscribeFrameSchema>

export const UnsubscribeFrameSchema = z.object({
  type: z.literal('unsubscribe'),
  // v4.2: requestId 必填，用于 RPC 应答匹配
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
})
export type UnsubscribeFrame = z.infer<typeof UnsubscribeFrameSchema>

export const SubscribeTaskFrameSchema = z.object({
  type: z.literal('subscribe-task'),
  requestId: z.string().min(1),
  taskId: z.string().min(1),
  /** 上次收到的事件 id，daemon 重放 id > lastEventId 的事件；不传或 0 表示拉全量 */
  lastEventId: z.number().optional(),
})
export type SubscribeTaskFrame = z.infer<typeof SubscribeTaskFrameSchema>

export const UnsubscribeTaskFrameSchema = z.object({
  type: z.literal('unsubscribe-task'),
  requestId: z.string().min(1),
  taskId: z.string().min(1),
})
export type UnsubscribeTaskFrame = z.infer<typeof UnsubscribeTaskFrameSchema>

export const PingFrameSchema = z.object({
  type: z.literal('ping'),
})
export type PingFrame = z.infer<typeof PingFrameSchema>

export const WsStreamFrameSchema = z.discriminatedUnion('type', [
  SubscribeFrameSchema,
  UnsubscribeFrameSchema,
  SubscribeTaskFrameSchema,
  UnsubscribeTaskFrameSchema,
  PingFrameSchema,
])
export type WsStreamFrame = z.infer<typeof WsStreamFrameSchema>
