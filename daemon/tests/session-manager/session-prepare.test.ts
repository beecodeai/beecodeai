import { describe, expect, it, vi } from 'vitest'
import { createSessionPrepare } from '../../src/session-manager/session-prepare'

const context = {
  session: { id: 's1', task_id: 't1', agent_id: 'a1', computer_id: 'c1' },
  agent: { id: 'a1', provider_id: 'p1' },
  task: { credential_ids: ['c1'] },
  repo: { id: 'r1' },
  memories: [],
} as never

describe('createSessionPrepare', () => {
  it('fetches context then materializes only declared credentials/provider before opening runtime', async () => {
    const calls: string[] = []
    const runtime = { close: vi.fn(), status: () => 'idle' as const }
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: vi.fn(async () => {
          calls.push('context')
          return context
        }),
        materializeCredential: vi.fn(async () => {
          calls.push('credential')
          return { credential_id: 'c1', env_text: '', files: [] }
        }),
        materializeProvider: vi.fn(async () => {
          calls.push('provider')
          return { provider_id: 'p1', env: {} }
        }),
      },
      materialize: vi.fn(async () => {
        calls.push('local-materialize')
      }),
      openRuntime: vi.fn(async () => {
        calls.push('runtime')
        return runtime
      }),
    })
    await expect(
      prepare({ session_id: 's1', task_id: 't1', agent_id: 'a1' }, new AbortController().signal),
    ).resolves.toBe(runtime)
    expect(calls).toEqual(['context', 'credential', 'local-materialize', 'provider', 'runtime'])
  })

  it('never opens runtime when any strict Server/materialize step fails', async () => {
    const openRuntime = vi.fn()
    const prepare = createSessionPrepare({
      server: {
        getExecutionContext: async () => context,
        materializeCredential: async () => {
          throw new Error('invalid credential')
        },
        materializeProvider: vi.fn(),
      },
      materialize: vi.fn(),
      openRuntime,
    })
    await expect(
      prepare({ session_id: 's1', task_id: 't1', agent_id: 'a1' }, new AbortController().signal),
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
      materialize: vi.fn(),
      openRuntime,
    })
    await expect(
      prepare({ session_id: 's1', task_id: 't1', agent_id: 'a1' }, abort.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(openRuntime).not.toHaveBeenCalled()
  })
})
