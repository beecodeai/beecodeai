import { describe, expect, it } from 'vitest'
import { type AgentConfig, getAgentStatus } from '@/services/agent-store'

const agent: AgentConfig = {
  id: 'agent-a',
  computerId: 'computer-a',
  displayName: 'Agent A',
  providerId: '',
  builtinModel: '',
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
})
