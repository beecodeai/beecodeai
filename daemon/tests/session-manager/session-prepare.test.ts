import { describe, expect, it, vi } from 'vitest'
import { ResourceMaterializationError } from '../../src/session-manager/resource-materialization'
import {
  createSessionPrepare,
  RecoveryTargetEndedError,
} from '../../src/session-manager/session-prepare'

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
      materialize: vi.fn(),
      openRuntime,
    })

    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, new AbortController().signal),
    ).resolves.toBeDefined()
    expect(materializeProvider).toHaveBeenCalledTimes(2)
    expect(openRuntime).toHaveBeenCalledOnce()
  })

  it('does not preload credentials at session start (target C)', async () => {
    const calls: string[] = []
    const runtime = { close: vi.fn(), status: () => 'idle' as const }
    const materializeCredential = vi.fn()
    const openRuntime = vi.fn(async (_request, materialization) => {
      expect(materialization.credentials).toEqual([])
      expect(materialization.credentialFailures).toEqual(new Map())
      calls.push('runtime')
      return runtime
    })
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: vi.fn(async () => {
          calls.push('context')
          return context
        }),
        materializeCredential,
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
      materialize: vi.fn(async () => {
        calls.push('local-materialize')
      }),
      openRuntime,
    })
    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, new AbortController().signal),
    ).resolves.toBe(runtime)
    // 会话启动不预载任何凭证：不调用 materializeCredential，也不本地写盘。
    expect(materializeCredential).not.toHaveBeenCalled()
    expect(calls).toEqual(['context', 'provider', 'runtime'])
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
      materialize: vi.fn(),
      openRuntime,
    })
    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, abort.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(openRuntime).not.toHaveBeenCalled()
  })

  it('surfaces Runtime opening failures without a session-level credential rollback', async () => {
    // 凭证归 Task Agent：prepare 失败不按会话回滚，避免误删同 Agent 其他会话在用的文件。
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () => context,
        materializeCredential: vi.fn(),
        materializeProvider: vi.fn(),
      },
      materialize: vi.fn(async () => undefined),
      openRuntime: async () => {
        throw new Error('Runtime open failed')
      },
    })
    await expect(
      prepare({ sessionId: 335153, taskId: 1013, agentId: 603396 }, new AbortController().signal),
    ).rejects.toThrow('Runtime open failed')
  })

  it('keeps the underlying execution context error as the failure cause for diagnostics', async () => {
    const detail = 'Invalid execution context (task.isPinned: Required)'
    const getExecutionContext = vi.fn(async () => {
      throw new Error(detail)
    })
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext,
        materializeCredential: vi.fn(),
        materializeProvider: vi.fn(),
      },
      materialize: vi.fn(),
      openRuntime: vi.fn(),
    })

    const error = await prepare(
      { sessionId: 335153, taskId: 1013, agentId: 603396 },
      new AbortController().signal,
    ).catch((value) => value)

    expect(error).toBeInstanceOf(ResourceMaterializationError)
    expect((error as Error).cause).toBeInstanceOf(Error)
    expect(((error as Error).cause as Error).message).toBe(detail)
  })

  it.each([
    ['task closed', { status: 'closed', agentIds: [603396] }],
    ['agent inactive', { status: 'open', agentIds: [] }],
  ] as const)('recovery guard converges ended when %s', async (_name, task) => {
    const openRuntime = vi.fn()
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () => ({
          ...context,
          agent: { ...context.agent, providerId: null },
          task: { credentialIds: [], ...task },
          repo: { ...context.repo, credentialIds: [] },
          referencedRepos: [],
        }),
        materializeCredential: vi.fn(),
        materializeProvider: vi.fn(),
      },
      materialize: vi.fn(),
      openRuntime,
    })

    await expect(
      prepare(
        { sessionId: 335153, taskId: 1013, agentId: 603396, recovery: true },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(RecoveryTargetEndedError)
    expect(openRuntime).not.toHaveBeenCalled()
  })
})
