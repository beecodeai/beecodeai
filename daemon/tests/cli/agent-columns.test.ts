/**
 * agent.ts 字段名测试
 *
 * 验证字段名匹配 Agent 真实返回，不引用不存在的字段（displayName、status）。
 */

import { describe, expect, it } from 'vitest'
import { AGENT_DETAIL_FIELDS, AGENT_LIST_FIELDS } from '../../src/cli/commands/agent.js'

describe('AGENT_LIST_FIELDS 字段名', () => {
  it('包含 name 而不是 displayName', () => {
    expect(AGENT_LIST_FIELDS).toContain('name')
    expect(AGENT_LIST_FIELDS).not.toContain('displayName')
  })

  it('不包含 status（schema 没有此字段）', () => {
    expect(AGENT_LIST_FIELDS).not.toContain('status')
  })

  it('包含 providerId（业务有用）', () => {
    expect(AGENT_LIST_FIELDS).toContain('providerId')
  })

  it('保留 id 和 updatedAt', () => {
    expect(AGENT_LIST_FIELDS).toContain('id')
    expect(AGENT_LIST_FIELDS).toContain('updatedAt')
  })
})

describe('AGENT_DETAIL_FIELDS 字段名', () => {
  it('包含 name 而不是 displayName', () => {
    expect(AGENT_DETAIL_FIELDS).toContain('name')
    expect(AGENT_DETAIL_FIELDS).not.toContain('displayName')
  })

  it('不包含 status（schema 没有此字段）', () => {
    expect(AGENT_DETAIL_FIELDS).not.toContain('status')
  })

  it('包含 canonical Computer 与 Runtime 归属', () => {
    expect(AGENT_DETAIL_FIELDS).toContain('computerId')
    expect(AGENT_DETAIL_FIELDS).toContain('runtimeType')
  })

  it('包含 providerId 与 description', () => {
    expect(AGENT_DETAIL_FIELDS).toContain('providerId')
    expect(AGENT_DETAIL_FIELDS).toContain('description')
  })
})
