/**
 * Wire inbound params schemas — session handlers
 *
 * 统一的 Session API 入参 schema。
 * 命名约定：{MethodName}ParamsSchema，类型为 {MethodName}Params。
 */

import { z } from 'zod'
import { DERIVED_STATUS_VALUES } from '../wire-outbound/sessions'

// session/list：按条件筛选 session
export const SessionListParamsSchema = z.object({
  task_id: z.string().optional(),
  agent_id: z.string().optional(),
  status: z.enum(DERIVED_STATUS_VALUES).optional(),
})
export type SessionListParams = z.infer<typeof SessionListParamsSchema>

// session/get：获取单个 session 详情
export const SessionGetParamsSchema = z.object({
  id: z.string().min(1),
})
export type SessionGetParams = z.infer<typeof SessionGetParamsSchema>

// session/getMessages：获取消息历史（分页，按 seq 倒序）
export const SessionGetMessagesParamsSchema = z.object({
  session_id: z.string().min(1),
  /** 翻页锚点：只返回 seq < beforeSeq 的消息；不传表示从最新开始 */
  beforeSeq: z.number().optional(),
  /** 每页条数，默认 50 */
  limit: z.number().optional(),
})
export type SessionGetMessagesParams = z.infer<typeof SessionGetMessagesParamsSchema>

// session/interrupt：中断当前 turn
export const SessionInterruptParamsSchema = z.object({
  session_id: z.string().min(1),
})
export type SessionInterruptParams = z.infer<typeof SessionInterruptParamsSchema>

// session/close：关闭 session
export const SessionCloseParamsSchema = z.object({
  id: z.string().min(1),
})
export type SessionCloseParams = z.infer<typeof SessionCloseParamsSchema>

// session/abandon：废弃 session（永久关闭，不可 reopen）
export const SessionAbandonParamsSchema = z.object({
  id: z.string().min(1),
})
export type SessionAbandonParams = z.infer<typeof SessionAbandonParamsSchema>

// session/getContextUsage：获取上下文用量
export const SessionGetContextUsageParamsSchema = z.object({
  session_id: z.string().min(1),
})
export type SessionGetContextUsageParams = z.infer<typeof SessionGetContextUsageParamsSchema>

// session/gitStatus：获取 session 工作目录的 Git 状态
export const SessionGitStatusParamsSchema = z.object({
  session_id: z.string().min(1),
})
export type SessionGitStatusParams = z.infer<typeof SessionGitStatusParamsSchema>
