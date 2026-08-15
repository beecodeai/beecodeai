/**
 * agent.ts 表格列定义测试
 *
 * 验证字段名匹配 Agent 真实返回（displayName, providerId 等），
 * 不引用不存在的字段（name, status）。
 *
 * Agent 真实字段来自 src/schemas/wire-outbound/agents.ts 的 AgentWithPathsSchema，
 * 实测 --json agent list 输出字段包含 canonical computerId/runtimeType 归属。
 */

import { describe, expect, it } from 'vitest'
import { AGENT_DETAIL_FIELDS, AGENT_LIST_COLUMNS } from '../../src/cli/commands/agent.js'

describe('AGENT_LIST_COLUMNS 字段名', () => {
  it('包含 displayName（不是错误的 name）', () => {
    const keys = AGENT_LIST_COLUMNS.map((c) => c.key)
    expect(keys).toContain('displayName')
    expect(keys).not.toContain('name')
  })

  it('不包含 status（schema 没有此字段）', () => {
    const keys = AGENT_LIST_COLUMNS.map((c) => c.key)
    expect(keys).not.toContain('status')
  })

  it('包含 providerId 列（业务有用）', () => {
    const keys = AGENT_LIST_COLUMNS.map((c) => c.key)
    expect(keys).toContain('providerId')
  })

  it('保留 id 和 updatedAt', () => {
    const keys = AGENT_LIST_COLUMNS.map((c) => c.key)
    expect(keys).toContain('id')
    expect(keys).toContain('updatedAt')
  })
})

describe('AGENT_DETAIL_FIELDS 字段名', () => {
  it('包含 displayName（不是错误的 name）', () => {
    const keys = AGENT_DETAIL_FIELDS.map(([k]) => k)
    expect(keys).toContain('displayName')
    expect(keys).not.toContain('name')
  })

  it('不包含 status（schema 没有此字段）', () => {
    const keys = AGENT_DETAIL_FIELDS.map(([k]) => k)
    expect(keys).not.toContain('status')
  })

  it('包含 canonical Computer 与 Runtime 归属', () => {
    const keys = AGENT_DETAIL_FIELDS.map(([k]) => k)
    expect(keys).toContain('computerId')
    expect(keys).toContain('runtimeType')
  })

  it('包含 providerId 字段', () => {
    const keys = AGENT_DETAIL_FIELDS.map(([k]) => k)
    expect(keys).toContain('providerId')
  })

  it('包含 description 字段', () => {
    const keys = AGENT_DETAIL_FIELDS.map(([k]) => k)
    expect(keys).toContain('description')
  })
})
