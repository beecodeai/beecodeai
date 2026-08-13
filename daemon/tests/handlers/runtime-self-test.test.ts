import { describe, expect, it, vi } from 'vitest'
import { createRuntimeSelfTestHandlers } from '../../src/handlers/runtime-self-test'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

const ctx: HandlerCtx = { registry: {} as SessionRegistry, requestId: 'self-test-r1' }
const providerResult = {
  results: [
    {
      protocol: 'openai' as const,
      model: 'model-a',
      status: 'success' as const,
      latency_ms: 1,
      reply: '收到',
    },
  ],
}

describe('Daemon Runtime self-test handlers', () => {
  it('strictly routes provider and Agent self-test identities to the host owner', async () => {
    const providerSelfTest = vi.fn(async () => providerResult)
    const agentSelfTest = vi.fn(async () => ({ agent_id: 'agent-a', ...providerResult }))
    const handlers = createRuntimeSelfTestHandlers({ providerSelfTest, agentSelfTest })

    await expect(
      handlers.provider(ctx, { session_id: 'session-a', provider_id: 'provider-a' }),
    ).resolves.toEqual(providerResult)
    await expect(
      handlers.agent(ctx, { session_id: 'session-a', agent_id: 'agent-a' }),
    ).resolves.toEqual({ agent_id: 'agent-a', ...providerResult })
    expect(providerSelfTest).toHaveBeenCalledWith('session-a', 'provider-a')
    expect(agentSelfTest).toHaveBeenCalledWith('session-a', 'agent-a')
  })

  it.each([
    ['provider', { session_id: 'session-a', provider_id: 'provider-a', secret: 'forbidden' }],
    ['agent', { session_id: 'session-a', agent_id: 'agent-a', server_url: 'forbidden' }],
  ] as const)('rejects unknown %s fields before materialization', async (kind, body) => {
    const operations = { providerSelfTest: vi.fn(), agentSelfTest: vi.fn() }
    const handlers = createRuntimeSelfTestHandlers(operations)
    await expect(handlers[kind](ctx, body)).rejects.toMatchObject({ code: 'InvalidParams' })
    expect(operations.providerSelfTest).not.toHaveBeenCalled()
    expect(operations.agentSelfTest).not.toHaveBeenCalled()
  })
})
