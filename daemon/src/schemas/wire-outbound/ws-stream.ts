/**
 * Wire outbound — v4.2 WebSocket stream 帧（daemon → client）
 *
 * 包括 4 类帧：
 * 1. RPC 响应帧：subscribe-response / unsubscribe-response
 *    - 与请求的 requestId 匹配；统一 {ok:true, result?} 或 {ok:false, error}
 * 2. 事件推送帧：event { event: StreamEvent }
 * 3. 心跳响应帧：pong
 *
 * daemon 出口侧用 safeParse 自校验；客户端接收侧也用此 schema 验帧。
 */

import { z } from 'zod'
import { StreamEventSchema } from '../stream'

// ─── 公共 ─────────────────────────────────────────────────────────────

export const WsRpcErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
})
export type WsRpcError = z.infer<typeof WsRpcErrorSchema>

// ─── subscribe-response ───────────────────────────────────────────────

export const SubscribedStatusSchema = z.enum([
  'preparing',
  'opening',
  'idle',
  'turn-running',
  'closing',
])
export type SubscribedStatus = z.infer<typeof SubscribedStatusSchema>

export const SubscribeResultSchema = z.object({
  firstAvailableSeq: z.number().int().nonnegative(),
  status: SubscribedStatusSchema,
})
export type SubscribeResult = z.infer<typeof SubscribeResultSchema>

export const SubscribeResponseOkSchema = z.object({
  type: z.literal('subscribe-response'),
  requestId: z.string().min(1),
  ok: z.literal(true),
  result: SubscribeResultSchema,
})

export const SubscribeResponseErrSchema = z.object({
  type: z.literal('subscribe-response'),
  requestId: z.string().min(1),
  ok: z.literal(false),
  error: WsRpcErrorSchema,
})

export const SubscribeResponseSchema = z.discriminatedUnion('ok', [
  SubscribeResponseOkSchema,
  SubscribeResponseErrSchema,
])
export type SubscribeResponse = z.infer<typeof SubscribeResponseSchema>

// ─── unsubscribe-response ─────────────────────────────────────────────

export const UnsubscribeResponseOkSchema = z.object({
  type: z.literal('unsubscribe-response'),
  requestId: z.string().min(1),
  ok: z.literal(true),
})

export const UnsubscribeResponseErrSchema = z.object({
  type: z.literal('unsubscribe-response'),
  requestId: z.string().min(1),
  ok: z.literal(false),
  error: WsRpcErrorSchema,
})

export const UnsubscribeResponseSchema = z.discriminatedUnion('ok', [
  UnsubscribeResponseOkSchema,
  UnsubscribeResponseErrSchema,
])
export type UnsubscribeResponse = z.infer<typeof UnsubscribeResponseSchema>

// ─── event 推送帧 ─────────────────────────────────────────────────────

export const StreamEventEnvelopeSchema = z.object({
  type: z.literal('event'),
  event: StreamEventSchema,
})
export type StreamEventEnvelope = z.infer<typeof StreamEventEnvelopeSchema>

// ─── pong ─────────────────────────────────────────────────────────────

export const PongSchema = z.object({
  type: z.literal('pong'),
})
export type Pong = z.infer<typeof PongSchema>

// ─── 出站帧 union（便于解析） ──────────────────────────────────────────

export const WsOutboundFrameSchema = z.discriminatedUnion('type', [
  SubscribeResponseOkSchema,
  SubscribeResponseErrSchema,
  UnsubscribeResponseOkSchema,
  UnsubscribeResponseErrSchema,
  StreamEventEnvelopeSchema,
  PongSchema,
])
export type WsOutboundFrame = z.infer<typeof WsOutboundFrameSchema>
