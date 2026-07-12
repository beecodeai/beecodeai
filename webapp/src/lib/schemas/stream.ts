/**
 * StreamEvent — WebSocket 流式推送的 discriminated union
 *
 * 服务端发送给客户端的消息类型（wire protocol v4.2）。
 * sessionId 单维度路由；seq 按 sessionId 单调递增、跨 turn 累计。
 *
 * v4.2 差异：删除 turn-scoped 的 `End` 事件，改由 SDKMessage 中
 * `data.type === 'result'` 标识 turn 边界；新增 `SessionTerminated`
 * 标识 session 终态（一辈子最多一帧）。
 */

import type { SDKMessage } from './messages'

// ─── SDKMessage 事件 ─────────────────────────────────────────────────

export type StreamEventSDKMessage = {
  type: 'SDKMessage'
  data: SDKMessage
  sessionId: string
  seq: number
}

// ─── SessionTerminated 事件 ─────────────────────────────────────────

/**
 * session 终态事件，一辈子最多一帧。
 * - reason 'dead'：SDK 子进程异常退出 / transport 错误，可能附带 error
 * - reason 'closed'：query/close RPC 或 idle TTL 触发的主动关闭
 */
export type StreamEventSessionTerminated = {
  type: 'SessionTerminated'
  data: {
    reason: 'dead' | 'closed'
    error?: { code: string; message: string }
  }
  sessionId: string
  seq: number
}

// ─── UserPrompt 事件 ─────────────────────────────────────────────────

/** daemon 写入的 canonical user prompt（非 SDK 消息，独立类型） */
export type StreamEventUserPrompt = {
  type: 'UserPrompt'
  data: { text: string }
  sessionId: string
  seq: number
}

// ─── Union ──────────────────────────────────────────────────────────

export type StreamEvent =
  | StreamEventSDKMessage
  | StreamEventSessionTerminated
  | StreamEventUserPrompt
