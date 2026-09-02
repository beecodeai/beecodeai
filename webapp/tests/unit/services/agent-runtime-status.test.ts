import { describe, expect, it } from 'vitest'
import { type AgentConfig, getAgentStatus } from '@/services/agent-store'

const agent: AgentConfig = {
  id: 1,
  computerId: 2,
  memoryPoolId: null,
  name: 'Agent A',
  providerId: null,
  builtinModel: '',
  modelId: null,
  modelApi: null,
  reasoningEffort: null,
  description: '',
  runtimeType: 'claude',
  order: null,
  createdAt: 1,
  updatedAt: 1,
}

describe('Agent Runtime status', () => {
  it('does not advertise builtin model availability for an unregistered Runtime', () => {
    expect(
      getAgentStatus(
        agent,
        [],
        [{ type: 'claude', registered: false, supportsBuiltinModels: true }],
      ),
    ).toBe('Runtime 未注册')
  })

  it('shows the concrete unavailable reason when adapter registration fails', () => {
    expect(
      getAgentStatus(
        agent,
        [],
        [
          {
            type: 'claude',
            registered: false,
            availability: 'unavailable',
            unavailableReason: 'Runtime adapter failed to register',
            supportsBuiltinModels: false,
          },
        ],
      ),
    ).toBe('Runtime adapter failed to register')
  })

  it('shows builtin default only for a registered Runtime with builtin model support', () => {
    expect(
      getAgentStatus(
        agent,
        [],
        [{ type: 'claude', registered: true, supportsBuiltinModels: true }],
      ),
    ).toBe('内置模型 · 默认')
  })

  it('shows Provider and model IDs for a broken self-configured reference', () => {
    expect(getAgentStatus({ ...agent, providerId: 42, modelId: 'gone' }, [])).toBe(
      '自配模型配置不可用 · Provider #42 · gone',
    )
  })
})
