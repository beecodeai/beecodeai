/**
 * Wire outbound — session 返回值 schema
 *
 * Session 行 schema 和消息信封 schema。
 * status 为从 registry + DB 派生的统一状态（6 值）。
 */

import { z } from 'zod'

/** 派生 status：从 registry + DB 计算的统一 session 状态 */
export const DERIVED_STATUS_VALUES = [
  'preparing',
  'opening',
  'idle',
  'turn-running',
  'turn-error',
  'closing',
  'ended',
  'failed',
] as const
export type DerivedStatus = (typeof DERIVED_STATUS_VALUES)[number]

// Session 行 schema（对应数据库记录 + 派生 status）
export const SessionRowSchema = z.object({
  id: z.string(),
  task_id: z.string(),
  agent_id: z.string(),
  workdir: z.string(),
  /** per-session SQLite store 文件路径（供 Agent 直接读 raw message 排查问题） */
  store_path: z.string(),
  status: z.enum(DERIVED_STATUS_VALUES),
  created_at: z.number(),
  ended_at: z.number().nullable(),
  ended_reason: z.string().nullable(),
})
export type SessionRowOut = z.infer<typeof SessionRowSchema>

// session/getMessages 返回值信封（v4.3: seq-based 分页）
export const SessionMessagesEnvelopeSchema = z.object({
  /** 按 seq 降序排列的 normalized 消息 */
  messages: z.array(z.unknown()),
  /** 同快照的 MAX(seq)（含 raw 行），供 WS subscribe lastSeq 衔接 */
  snapshotSeq: z.number(),
  /** 是否有更早的消息 */
  hasMore: z.boolean().optional(),
})
export type SessionMessagesEnvelopeOut = z.infer<typeof SessionMessagesEnvelopeSchema>

// session/interrupt 返回值
export const SessionInterruptResponseSchema = z.object({
  interrupted: z.literal(true),
})
export type SessionInterruptResponseOut = z.infer<typeof SessionInterruptResponseSchema>

// session/gitStatus 返回值
export const GitChangeSchema = z.object({
  code: z.string(),
  path: z.string(),
  oldPath: z.string().optional(),
})
export const GitStatusResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('git'),
    branch: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('branch'), name: z.string() }),
      z.object({ kind: z.literal('detached'), oid: z.string() }),
      z.object({ kind: z.literal('unborn'), name: z.string() }),
    ]),
    isClean: z.boolean(),
    changes: z.array(GitChangeSchema),
  }),
  z.object({ status: z.literal('not_git') }),
  z.object({
    status: z.literal('error'),
    reason: z.enum(['timeout', 'output_limit', 'git_not_found', 'command_failed']),
    message: z.string(),
  }),
])
export type GitStatusResponseOut = z.infer<typeof GitStatusResponseSchema>
