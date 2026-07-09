/**
 * Session 相关类型 zod schema
 *
 * v4.4: Session 状态重构 — 去掉 DB status/opened 字段，Registry 作为唯一状态源。
 * status 直接使用 AgentState 类型（统一为 8 值联合：含 turn-error）。
 */

import { z } from 'zod'
import { AGENT_STATE_VALUES } from '@/utils/agent-state'

// SessionRow — daemon session 记录（对应 SQLite sessions 表 + 派生 status）
export const SessionRowSchema = z.object({
  id: z.string(),
  task_id: z.string(),
  agent_id: z.string(),
  workdir: z.string(),
  status: z.enum(AGENT_STATE_VALUES),
  created_at: z.number(),
  ended_at: z.number().nullable(),
  ended_reason: z.string().nullable(),
})

export type SessionRow = z.infer<typeof SessionRowSchema>

// ActiveSessionInfo — session/listActive 返回（已废弃，后端已删除此接口）
// export const ActiveSessionInfoSchema = z.object({
//   sessionId: z.string(),
//   status: z.enum(['idle', 'turn-running', 'closing']),
//   lastTurnAt: z.number().optional(),
// })

// export type ActiveSessionInfo = z.infer<typeof ActiveSessionInfoSchema>

// SessionMessage
export const SessionMessageSchema = z.object({
  type: z.enum(['user', 'assistant', 'system']),
  uuid: z.string(),
  session_id: z.string(),
  message: z.unknown(),
  parent_tool_use_id: z.null(),
})

export type SessionMessage = z.infer<typeof SessionMessageSchema>

// ElicitationRequest
export const ElicitationRequestSchema = z.object({
  serverName: z.string(),
  message: z.string(),
  mode: z.enum(['form', 'url']).optional(),
  url: z.string().optional(),
  elicitationId: z.string().optional(),
  requestedSchema: z.record(z.string(), z.unknown()).optional(),
  title: z.string().optional(),
  displayName: z.string().optional(),
  description: z.string().optional(),
})

export type ElicitationRequest = z.infer<typeof ElicitationRequestSchema>
