import { describe, expect, it, vi } from 'vitest'
import { createSessionPrepare } from '../../src/session-manager/session-prepare'

const context = {
  session: { id: 's1', taskId: 1013, agentId: 'a1', computerId: 'c1' },
  agent: { id: 'a1', providerId: 'p1' },
  task: { credentialIds: ['task', 'shared', 'task'] },
  repo: { id: 'r1', credentialIds: ['repo', 'shared'] },
  referencedRepos: [
    { id: 'rr1', credentialIds: ['referenced', 'repo'] },
    { id: 'rr2', credentialIds: ['last', 'shared'] },
  ],
  memories: [],
} as never

describe('createSessionPrepare', () => {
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
          return { credentialId, envText: '', files: [] }
        }),
        materializeProvider: vi.fn(async () => {
          calls.push('provider')
          return { providerId: 'p1', env: {} }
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
      prepare({ sessionId: 's1', taskId: 1013, agentId: 'a1' }, new AbortController().signal),
    ).resolves.toBe(runtime)
    expect(calls).toEqual([
      'context',
      'credential:task',
      'local-materialize',
      'credential:shared',
      'local-materialize',
      'credential:repo',
      'local-materialize',
      'credential:referenced',
      'local-materialize',
      'credential:last',
      'local-materialize',
      'provider',
      'runtime',
    ])
  })

  it('never opens runtime when any strict Server/materialize step fails', async () => {
    const openRuntime = vi.fn()
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () =>
          ({
            ...context,
            task: { credentialIds: ['task'] },
            repo: { ...context.repo, credentialIds: [] },
            referencedRepos: [],
          }) as never,
        materializeCredential: async () => {
          throw new Error('invalid credential')
        },
        materializeProvider: vi.fn(),
      },
      rollback: vi.fn(async () => undefined),
      materialize: vi.fn(),
      openRuntime,
    })
    await expect(
      prepare({ sessionId: 's1', taskId: 1013, agentId: 'a1' }, new AbortController().signal),
    ).rejects.toThrow('invalid credential')
    expect(openRuntime).not.toHaveBeenCalled()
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
      prepare({ sessionId: 's1', taskId: 1013, agentId: 'a1' }, abort.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(openRuntime).not.toHaveBeenCalled()
  })

  it('rolls back all materialized assets when a later credential fails', async () => {
    const rollback = vi.fn(async () => undefined)
    const openRuntime = vi.fn()
    const twoCredentials = {
      ...context,
      task: { credentialIds: ['c1'] },
      repo: { ...context.repo, credentialIds: ['c2'] },
      referencedRepos: [],
    } as never
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () => twoCredentials,
        materializeCredential: vi
          .fn()
          .mockResolvedValueOnce({ credentialId: 'c1', envText: 'CANARY', files: [] })
          .mockRejectedValueOnce(new Error('second credential failed')),
        materializeProvider: vi.fn(),
      },
      materialize: vi.fn(async () => undefined),
      rollback,
      openRuntime,
    })
    await expect(
      prepare({ sessionId: 's1', taskId: 1013, agentId: 'a1' }, new AbortController().signal),
    ).rejects.toThrow('second credential failed')
    expect(rollback).toHaveBeenCalledWith('s1')
    expect(openRuntime).not.toHaveBeenCalled()
  })

  it('rolls back materialized assets when provider or Runtime opening fails', async () => {
    const rollback = vi.fn(async () => undefined)
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () => context,
        materializeCredential: async () => ({ credentialId: 'c1', envText: 'CANARY', files: [] }),
        materializeProvider: async () => ({ providerId: 'p1', env: {} }),
      },
      materialize: vi.fn(async () => undefined),
      rollback,
      openRuntime: async () => {
        throw new Error('Runtime open failed')
      },
    })
    await expect(
      prepare({ sessionId: 's1', taskId: 1013, agentId: 'a1' }, new AbortController().signal),
    ).rejects.toThrow('Runtime open failed')
    expect(rollback).toHaveBeenCalledWith('s1')
  })
})
