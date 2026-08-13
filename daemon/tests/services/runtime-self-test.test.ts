import { describe, expect, it, vi } from 'vitest'
import { createRuntimeSelfTestOperations } from '../../src/services/runtime-self-test'

const context = {
  session: { id: 's1', task_id: 't1', agent_id: 'a1', computer_id: 'c1' },
  agent: { id: 'a1', provider_id: 'p1' },
}

describe('Daemon host Runtime self-test owner', () => {
  it('materializes provider by session identity and keeps the secret inside execution', async () => {
    const secret = 'SELF_TEST_SECRET_CANARY'
    const server = {
      getExecutionContext: vi.fn(async () => context as never),
      materializeProvider: vi.fn(async () => ({
        provider_id: 'p1',
        env: { OPENAI_API_KEY: secret },
      })),
    }
    const testProvider = vi.fn(async (env: Record<string, string>) => {
      expect(env.OPENAI_API_KEY).toBe(secret)
      return { results: [] }
    })
    const operations = createRuntimeSelfTestOperations({ server: () => server, testProvider })

    await expect(operations.providerSelfTest('s1', 'p1')).resolves.toEqual({ results: [] })
    expect(server.getExecutionContext).toHaveBeenCalledWith({ session_id: 's1' })
    expect(server.materializeProvider).toHaveBeenCalledWith('s1', 'p1')
    expect(testProvider).toHaveBeenCalledWith({ OPENAI_API_KEY: secret })
  })

  it('rejects a Provider outside the validated Session relationship', async () => {
    const server = {
      getExecutionContext: vi.fn(async () => context as never),
      materializeProvider: vi.fn(),
    }
    const operations = createRuntimeSelfTestOperations({ server: () => server })

    await expect(operations.providerSelfTest('s1', 'other')).rejects.toThrow('relationship')
    expect(server.materializeProvider).not.toHaveBeenCalled()
  })

  it('derives the Agent provider only from the validated Session relationship', async () => {
    const server = {
      getExecutionContext: vi.fn(async () => context as never),
      materializeProvider: vi.fn(async () => ({ provider_id: 'p1', env: {} })),
    }
    const operations = createRuntimeSelfTestOperations({
      server: () => server,
      testProvider: vi.fn(async () => ({ results: [] })),
    })

    await expect(operations.agentSelfTest('s1', 'a1')).resolves.toEqual({
      agent_id: 'a1',
      results: [],
    })
    expect(server.getExecutionContext).toHaveBeenCalledWith({ session_id: 's1', agent_id: 'a1' })
    expect(server.materializeProvider).toHaveBeenCalledWith('s1', 'p1')
  })

  it('fails closed on relationship errors before materializing a Provider', async () => {
    const server = {
      getExecutionContext: vi.fn(
        async () =>
          ({
            ...context,
            session: { ...context.session, agent_id: 'other' },
          }) as never,
      ),
      materializeProvider: vi.fn(),
    }
    const operations = createRuntimeSelfTestOperations({ server: () => server })

    await expect(operations.agentSelfTest('s1', 'a1')).rejects.toThrow('relationship')
    expect(server.materializeProvider).not.toHaveBeenCalled()
  })
})
