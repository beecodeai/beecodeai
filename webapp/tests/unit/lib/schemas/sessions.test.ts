/**
 * SessionRowSchema 测试 — 验证 zod schema 接受所有 AgentState 状态
 *
 * 重点：之前 DERIVED_STATUS_VALUES 遗漏了 turn-error，导致后端返回 turn-error 时
 * 会被 zod 拒绝。本测试验证修复后所有 8 个状态都能通过校验。
 */

import { describe, expect, it } from 'vitest'
import { SessionRowSchema } from '@/lib/schemas/sessions.js'
import { AGENT_STATE_VALUES } from '@/utils/agent-state.js'

const VALID_ROW = {
  id: 'sess-1',
  task_id: 'task-1',
  agent_id: 'agent-1',
  workdir: '/tmp',
  created_at: 1700000000000,
  ended_at: null,
  ended_reason: null,
} as const

describe('SessionRowSchema — status 字段', () => {
  it('接受所有 AgentState 值（包括 turn-error）', () => {
    for (const status of AGENT_STATE_VALUES) {
      const result = SessionRowSchema.safeParse({ ...VALID_ROW, status })
      expect(result.success, `status=${status} 应该被接受`).toBe(true)
    }
  })

  it('接受 turn-error 状态（之前 DERIVED_STATUS_VALUES 遗漏的关键状态）', () => {
    const result = SessionRowSchema.safeParse({ ...VALID_ROW, status: 'turn-error' })
    expect(result.success).toBe(true)
  })

  it('拒绝非法 status 值', () => {
    const result = SessionRowSchema.safeParse({ ...VALID_ROW, status: 'running' })
    expect(result.success).toBe(false)
  })

  it('ended_at 接受 null 或 number', () => {
    const r1 = SessionRowSchema.safeParse({ ...VALID_ROW, status: 'idle', ended_at: null })
    const r2 = SessionRowSchema.safeParse({
      ...VALID_ROW,
      status: 'ended',
      ended_at: 1700000001000,
    })
    expect(r1.success).toBe(true)
    expect(r2.success).toBe(true)
  })
})
