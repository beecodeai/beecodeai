/**
 * AGENT_STATE_VALUES 与 AgentState 类型同步性测试
 *
 * 验证：
 * - AGENT_STATE_VALUES 数组包含全部 8 个 AgentState 字面量
 * - 顺序符合业务语义（preparing → opening → ... → failed）
 * - 与 AGENT_STATE_META 的 key 集合完全一致
 */

import { describe, expect, it } from 'vitest'
import {
  AGENT_STATE_META,
  AGENT_STATE_VALUES,
  type AgentState,
  isAgentActive,
} from '@/utils/agent-state.js'

describe('AGENT_STATE_VALUES — AgentState 值数组', () => {
  it('包含全部 8 个 AgentState 字面量', () => {
    expect(AGENT_STATE_VALUES).toEqual([
      'preparing',
      'opening',
      'idle',
      'turn-running',
      'turn-error',
      'closing',
      'ended',
      'failed',
    ])
  })

  it('包含 turn-error（之前 DERIVED_STATUS_VALUES 遗漏的状态）', () => {
    expect(AGENT_STATE_VALUES).toContain('turn-error')
  })

  it('每个值都是合法的 AgentState key（与 AGENT_STATE_META 完全一致）', () => {
    const metaKeys = Object.keys(AGENT_STATE_META).sort()
    const valueKeys = [...AGENT_STATE_VALUES].sort()
    expect(valueKeys).toEqual(metaKeys)
  })
})

describe('isAgentActive', () => {
  it('turn-running → true', () => {
    expect(isAgentActive('turn-running')).toBe(true)
  })
  it('preparing → true', () => {
    expect(isAgentActive('preparing')).toBe(true)
  })
  it('opening → true', () => {
    expect(isAgentActive('opening')).toBe(true)
  })
  it('turn-error → false（已结束一轮，可接受新 turn 但不算活跃）', () => {
    expect(isAgentActive('turn-error')).toBe(false)
  })
  it('ended → false', () => {
    expect(isAgentActive('ended')).toBe(false)
  })
  it('failed → false', () => {
    expect(isAgentActive('failed')).toBe(false)
  })
  it('idle → false', () => {
    expect(isAgentActive('idle')).toBe(false)
  })
  it('closing → false', () => {
    expect(isAgentActive('closing')).toBe(false)
  })
})

// 类型层面的编译期校验（如果类型不匹配会编译失败）
const _typeCheck: AgentState = AGENT_STATE_VALUES[0]
void _typeCheck
