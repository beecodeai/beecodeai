/**
 * Wire*Options — Wire 协议层的选项类型（zod）
 *
 * WireQueryOptions 从 schemas/options.ts 的 SdkOptionsSchema 重导出。
 * Session 相关 Wire*Options 独立定义。
 */

import { z } from 'zod'

// ─── ActiveSessionInfo ────────────────────────────────────────────────

export const ActiveSessionInfoSchema = z.object({
  sessionId: z.string(),
  status: z.enum(['idle', 'turn-running', 'closing', 'dead']),
  lastTurnAt: z.number().optional(),
})

export type ActiveSessionInfo = z.infer<typeof ActiveSessionInfoSchema>

// ─── Session Wire*Options ─────────────────────────────────────────────

// WireSessionMutationOptions
export const WireSessionMutationOptionsSchema = z.object({
  dir: z.string().optional(),
})

export type WireSessionMutationOptions = z.infer<typeof WireSessionMutationOptionsSchema>

// WireSessionInfoOptions
export const WireSessionInfoOptionsSchema = z.object({
  dir: z.string().optional(),
})

export type WireSessionInfoOptions = z.infer<typeof WireSessionInfoOptionsSchema>

// WireSessionMessagesOptions（v4.3: seq-based 分页）
export const WireSessionMessagesOptionsSchema = z.object({
  /** 翻页锚点：只返回 seq < beforeSeq 的消息；不传表示从最新开始 */
  beforeSeq: z.number().optional(),
  /** 每页条数 */
  limit: z.number().optional(),
})

export type WireSessionMessagesOptions = z.infer<typeof WireSessionMessagesOptionsSchema>

// WireListSessionsOptions
export const WireListSessionsOptionsSchema = z.object({
  dir: z.string().optional(),
  limit: z.number().optional(),
  offset: z.number().optional(),
  includeWorktrees: z.boolean().optional(),
})

export type WireListSessionsOptions = z.infer<typeof WireListSessionsOptionsSchema>

// WireForkSessionOptions
export const WireForkSessionOptionsSchema = z.object({
  dir: z.string().optional(),
  upToMessageId: z.string().optional(),
  title: z.string().optional(),
})

export type WireForkSessionOptions = z.infer<typeof WireForkSessionOptionsSchema>

// WireSubagentMessagesOptions
export const WireSubagentMessagesOptionsSchema = z.object({
  dir: z.string().optional(),
  limit: z.number().optional(),
  offset: z.number().optional(),
})

export type WireSubagentMessagesOptions = z.infer<typeof WireSubagentMessagesOptionsSchema>

// WireListSubagentsOptions (新增，对齐 SDK ListSubagentsOptions)
export const WireListSubagentsOptionsSchema = z.object({
  dir: z.string().optional(),
})

export type WireListSubagentsOptions = z.infer<typeof WireListSubagentsOptionsSchema>

// ─── ConnectionStatus ────────────────────────────────────────────────

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
