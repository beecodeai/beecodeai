import { describe, expect, it } from 'vitest'
import { type AgentConfig, fromApi, isEligibleAgent } from '@/services/agent-store'

const base = {
  id: 2,
  computerId: 1,
  name: 'B',
  providerId: null,
  builtinModel: null,
  modelId: null,
  modelApi: null,
  reasoningEffort: null,
  toolsMode: null,
  description: '',
  runtimeType: 'claude',
  order: null,
  createdAt: 1,
  updatedAt: 1,
}

describe('agent eligibility', () => {
  it('fromApi 缺省 ownerStatus 视为 active，disabled 保留', () => {
    expect(fromApi({ ...base, ownerStatus: 'disabled' } as never).ownerStatus).toBe('disabled')
    expect(fromApi(base as never).ownerStatus).toBe('active')
  })

  it('owner active 且 Computer 未删 → 可用', () => {
    const agent = { ...base, ownerStatus: 'active' } as AgentConfig
    expect(isEligibleAgent(agent, new Set([1]))).toBe(true)
  })

  it('owner disabled → 不可用（即使 Computer 未删）', () => {
    const agent = { ...base, ownerStatus: 'disabled' } as AgentConfig
    expect(isEligibleAgent(agent, new Set([1]))).toBe(false)
  })

  it('Computer 已删（不在未删电脑集合）→ 不可用', () => {
    const agent = { ...base, ownerStatus: 'active' } as AgentConfig
    expect(isEligibleAgent(agent, new Set([99]))).toBe(false)
  })
})
