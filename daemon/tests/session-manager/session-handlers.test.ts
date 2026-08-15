import { describe, expect, it, vi } from 'vitest'
import { createDaemonSessionHandlers } from '../../src/session-manager/session-handlers'
import { SessionManager } from '../../src/session-manager/session-manager'

function manager() {
  return new SessionManager({ prepare: vi.fn(() => new Promise(() => undefined)) })
}

describe('daemon session handlers', () => {
  it('implements strict canonical ensure and stop responses', async () => {
    const sessionManager = manager()
    const handlers = createDaemonSessionHandlers(sessionManager)
    await expect(
      handlers.ensure({} as never, { sessionId: 's1', taskId: 't1', agentId: 'a1' }),
    ).resolves.toEqual({ status: 'accepted', lastStatus: 'preparing' })
    await expect(
      handlers.ensure(
        {} as never,
        { sessionId: 's1', taskId: 't1', agentId: 'a1', extra: true } as never,
      ),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
    await expect(
      handlers.stop({} as never, { sessionId: 'missing', reason: 'close' }),
    ).resolves.toEqual({ status: 'already_stopped' })
  })

  it('returns exact workdirs for each active Session in a filtered batch', async () => {
    const sessionManager = new SessionManager({
      prepare: async (request) => ({
        workdir: `/runtime/${request.sessionId} exact`,
        close: vi.fn(),
        status: () => 'idle' as const,
      }),
    })
    const handlers = createDaemonSessionHandlers(sessionManager)
    await sessionManager.ensure({ sessionId: 'a', taskId: 'same-task', agentId: 'same-agent' })
    await sessionManager.ensure({ sessionId: 'b', taskId: 'same-task', agentId: 'same-agent' })
    await Promise.all([
      sessionManager.waitForBackground('a'),
      sessionManager.waitForBackground('b'),
    ])

    await expect(handlers.status({} as never, { sessionIds: ['b', 'a'] })).resolves.toEqual({
      sessions: [
        {
          sessionId: 'b',
          runtimePresent: true,
          lastStatus: 'idle',
          workdir: '/runtime/b exact',
        },
        {
          sessionId: 'a',
          runtimePresent: true,
          lastStatus: 'idle',
          workdir: '/runtime/a exact',
        },
      ],
    })
  })

  it('implements batch status omission, explicit empty and unknown ID semantics', async () => {
    const sessionManager = manager()
    const handlers = createDaemonSessionHandlers(sessionManager)
    await sessionManager.ensure({ sessionId: 'b', taskId: 't1', agentId: 'a1' })
    await sessionManager.ensure({ sessionId: 'a', taskId: 't2', agentId: 'a2' })
    await expect(handlers.status({} as never, {})).resolves.toEqual({
      sessions: [
        { sessionId: 'a', runtimePresent: false, lastStatus: 'preparing' },
        { sessionId: 'b', runtimePresent: false, lastStatus: 'preparing' },
      ],
    })
    await expect(handlers.status({} as never, { sessionIds: [] })).resolves.toEqual({
      sessions: [],
    })
    await expect(handlers.status({} as never, { sessionIds: ['missing'] })).resolves.toEqual({
      sessions: [{ sessionId: 'missing', runtimePresent: false, lastStatus: 'not_running' }],
    })
  })
})

it('strictly accepts eventsAvailable as a stateless wake', async () => {
  const sessionManager = manager()
  const handlers = createDaemonSessionHandlers(sessionManager)
  await sessionManager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
  await expect(handlers.eventsAvailable({} as never, { sessionId: 's1' })).resolves.toEqual({
    status: 'accepted',
  })
  await expect(
    handlers.eventsAvailable({} as never, { sessionId: 's1', event: {} } as never),
  ).rejects.toMatchObject({ code: 'InvalidParams' })
  await expect(
    handlers.eventsAvailable({} as never, { sessionId: 'missing' }),
  ).rejects.toMatchObject({ code: 'SessionNotFound' })
})
