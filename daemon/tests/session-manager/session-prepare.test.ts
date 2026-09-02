import { describe, expect, it, vi } from 'vitest'
import { createSessionPrepare } from '../../src/session-manager/session-prepare'

const context = {
  session: { id: 335153, taskId: 1013, agentId: 603396, computerId: 859458 },
  agent: { id: 603396, providerId: 462068 },
  task: { credentialIds: [150227, 125972, 150227] },
  repo: { id: 'r1', credentialIds: [488764, 125972] },
  referencedRepos: [
    { id: 'rr1', credentialIds: [730758, 488764] },
    { id: 'rr2', credentialIds: [822812, 125972] },
  ],
  agentMemory: '',
  memories: [],
} as never

describe('createSessionPrepare', () => {
  it('retries a temporary execution context failure before preparing resources', async () => {
    const getExecutionContext = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary disconnect'))
      .mockResolvedValueOnce({
        ...context,
        agent: { ...context.agent, providerId: null },
        task: { credentialIds: [] },
        repo: { ...context.repo, credentialIds: [] },
        referencedRepos: [],
      })
    const openRuntime = vi.fn(async () => ({ close: vi.fn(), status: () => 'idle' as const }))
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext,
        materializeCredential: vi.fn(),
        materializeProvider: vi.fn(),
      },
      rollback: vi.fn(async () => undefined),
      materialize: vi.fn(),
      openRuntime,
    })

    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, new AbortController().signal),
    ).resolves.toBeDefined()
    expect(getExecutionContext).toHaveBeenCalledTimes(2)
    expect(openRuntime).toHaveBeenCalledOnce()
  })

  it('retries a temporary provider failure before opening the Runtime', async () => {
    const materializeProvider = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary disconnect'))
      .mockResolvedValueOnce({
        providerId: 462068,
        apiKey: 'key',
        baseUrl: 'https://provider.test',
        modelId: null,
        modelApi: 'anthropic.messages',
        reasoningEffort: null,
      })
    const openRuntime = vi.fn(async () => ({ close: vi.fn(), status: () => 'idle' as const }))
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () => ({
          ...context,
          task: { credentialIds: [] },
          repo: { ...context.repo, credentialIds: [] },
          referencedRepos: [],
        }),
        materializeCredential: vi.fn(),
        materializeProvider,
      },
      rollback: vi.fn(async () => undefined),
      materialize: vi.fn(),
      openRuntime,
    })

    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, new AbortController().signal),
    ).resolves.toBeDefined()
    expect(materializeProvider).toHaveBeenCalledTimes(2)
    expect(openRuntime).toHaveBeenCalledOnce()
  })

  it('materializes Task, current Repo, and referenced Repo credentials once in canonical order', async () => {
    const calls: string[] = []
    const runtime = { close: vi.fn(), status: () => 'idle' as const }
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: vi.fn(async () => {
          calls.push('context')
          return context
        }),
        materializeCredential: vi.fn(async (_sessionId, credentialId) => {
          calls.push(`credential:${credentialId}`)
          return {
            credentialId,
            name: 'Fixture credential',
            instructions: '',
            envKeys: [],
            envText: '',
            files: [],
          }
        }),
        materializeProvider: vi.fn(async () => {
          calls.push('provider')
          return {
            providerId: 462068,
            apiKey: 'key',
            baseUrl: 'https://provider.test',
            modelId: null,
            modelApi: 'anthropic.messages',
            reasoningEffort: null,
          }
        }),
      },
      rollback: vi.fn(async () => undefined),
      materialize: vi.fn(async () => {
        calls.push('local-materialize')
      }),
      openRuntime: vi.fn(async () => {
        calls.push('runtime')
        return runtime
      }),
    })
    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, new AbortController().signal),
    ).resolves.toBe(runtime)
    expect(calls).toEqual([
      'context',
      'credential:150227',
      'local-materialize',
      'credential:125972',
      'local-materialize',
      'credential:488764',
      'local-materialize',
      'credential:730758',
      'local-materialize',
      'credential:822812',
      'local-materialize',
      'provider',
      'runtime',
    ])
  })

  it('continues with an independent failure when an optional credential is unavailable', async () => {
    const runtime = { close: vi.fn(), status: () => 'idle' as const }
    const openRuntime = vi.fn(async (_request, materialization) => {
      expect(materialization.credentials).toEqual([])
      expect(materialization.credentialFailures).toEqual(new Map([[150227, 'not_found']]))
      return runtime
    })
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () =>
          ({
            ...context,
            task: { credentialIds: [150227] },
            repo: { ...context.repo, credentialIds: [] },
            referencedRepos: [],
          }) as never,
        materializeCredential: async () => {
          const { ResourceMaterializationError } = await import(
            '../../src/session-manager/resource-materialization'
          )
          throw new ResourceMaterializationError('not_found', false)
        },
        materializeProvider: vi.fn(),
      },
      rollback: vi.fn(async () => undefined),
      materialize: vi.fn(),
      openRuntime,
    })
    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, new AbortController().signal),
    ).resolves.toBe(runtime)
    expect(openRuntime).toHaveBeenCalledOnce()
  })

  it('checks abort after every await boundary', async () => {
    const abort = new AbortController()
    const openRuntime = vi.fn()
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () => {
          abort.abort()
          return context
        },
        materializeCredential: vi.fn(),
        materializeProvider: vi.fn(),
      },
      rollback: vi.fn(async () => undefined),
      materialize: vi.fn(),
      openRuntime,
    })
    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, abort.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(openRuntime).not.toHaveBeenCalled()
  })

  it('keeps successful credentials when a later credential fails', async () => {
    const rollback = vi.fn(async () => undefined)
    const openRuntime = vi.fn(async (_request, materialization) => {
      expect(materialization.credentials.map((item) => item.credentialId)).toEqual([859458])
      expect(materialization.credentialFailures).toEqual(new Map([[140408, 'not_found']]))
    })
    const twoCredentials = {
      ...context,
      task: { credentialIds: [859458] },
      repo: { ...context.repo, credentialIds: [140408] },
      referencedRepos: [],
    } as never
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () => twoCredentials,
        materializeCredential: vi.fn(async (_sessionId, credentialId) => {
          if (credentialId === 140408) {
            const { ResourceMaterializationError } = await import(
              '../../src/session-manager/resource-materialization'
            )
            throw new ResourceMaterializationError('not_found', false)
          }
          return {
            credentialId: 859458,
            name: 'Fixture credential',
            instructions: '',
            envKeys: [],
            envText: 'CANARY',
            files: [],
          }
        }),
        materializeProvider: vi.fn(),
      },
      materialize: vi.fn(async () => undefined),
      rollback,
      openRuntime,
    })
    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, new AbortController().signal),
    ).resolves.toBeUndefined()
    expect(rollback).not.toHaveBeenCalled()
    expect(openRuntime).toHaveBeenCalledOnce()
  })

  it('rolls back materialized assets when provider or Runtime opening fails', async () => {
    const rollback = vi.fn(async () => undefined)
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () => context,
        materializeCredential: async () => ({
          credentialId: 859458,
          name: 'Fixture credential',
          instructions: '',
          envKeys: [],
          envText: 'CANARY',
          files: [],
        }),
        materializeProvider: async () => ({
          providerId: 462068,
          apiKey: 'key',
          baseUrl: 'https://provider.test',
          modelId: null,
          modelApi: 'anthropic.messages',
          reasoningEffort: null,
        }),
      },
      materialize: vi.fn(async () => undefined),
      rollback,
      openRuntime: async () => {
        throw new Error('Runtime open failed')
      },
    })
    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, new AbortController().signal),
    ).rejects.toThrow('Runtime open failed')
    expect(rollback).toHaveBeenCalledWith(335153)
  })
})
