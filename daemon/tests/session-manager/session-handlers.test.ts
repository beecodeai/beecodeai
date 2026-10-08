import { describe, expect, it, vi } from 'vitest'
import { createDaemonSessionHandlers } from '../../src/session-manager/session-handlers'
import { SessionManager } from '../../src/session-manager/session-manager'

function manager() {
  return new SessionManager({ prepare: vi.fn(() => new Promise(() => undefined)) })
}

describe('daemon session handlers', () => {
  it('accepts canonical ensure and stop responses and ignores unknown inbound fields', async () => {
    const sessionManager = manager()
    const handlers = createDaemonSessionHandlers(sessionManager)
    await expect(
      handlers.ensure({} as never, { sessionId: 335153, taskId: 1013, agentId: 603396 }),
    ).resolves.toEqual({
      status: 'accepted',
      lastStatus: 'preparing',
      disposition: 'started',
    })
    await expect(
      handlers.ensure(
        {} as never,
        { sessionId: 335154, taskId: 1013, agentId: 603396, extra: true } as never,
      ),
    ).resolves.toEqual({
      status: 'accepted',
      lastStatus: 'preparing',
      disposition: 'started',
    })
    await expect(
      handlers.stop({} as never, { sessionId: 549306, reason: 'close' }),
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
    await sessionManager.ensure({ sessionId: 155908, taskId: 1011, agentId: 208811 })
    await sessionManager.ensure({ sessionId: 338682, taskId: 1011, agentId: 208811 })
    await Promise.all([
      sessionManager.waitForBackground(155908),
      sessionManager.waitForBackground(338682),
    ])

    await expect(handlers.status({} as never, { sessionIds: [338682, 155908] })).resolves.toEqual({
      sessions: [
        {
          sessionId: 338682,
          runtimePresent: true,
          lastStatus: 'idle',
          workdir: '/runtime/338682 exact',
          checkpoint: null,
        },
        {
          sessionId: 155908,
          runtimePresent: true,
          lastStatus: 'idle',
          workdir: '/runtime/155908 exact',
          checkpoint: null,
        },
      ],
    })
  })

  it('implements batch status omission, explicit empty and unknown ID semantics', async () => {
    const sessionManager = manager()
    const handlers = createDaemonSessionHandlers(sessionManager)
    await sessionManager.ensure({ sessionId: 338682, taskId: 1013, agentId: 603396 })
    await sessionManager.ensure({ sessionId: 155908, taskId: 1014, agentId: 28826 })
    await expect(handlers.status({} as never, {})).resolves.toEqual({
      sessions: [
        { sessionId: 155908, runtimePresent: false, lastStatus: 'preparing', checkpoint: null },
        { sessionId: 338682, runtimePresent: false, lastStatus: 'preparing', checkpoint: null },
      ],
    })
    await expect(handlers.status({} as never, { sessionIds: [] })).resolves.toEqual({
      sessions: [],
    })
    await expect(handlers.status({} as never, { sessionIds: [549306] })).resolves.toEqual({
      sessions: [
        {
          sessionId: 549306,
          runtimePresent: false,
          lastStatus: 'not_running',
          checkpoint: null,
        },
      ],
    })
  })
})

it('accepts eventsAvailable as a stateless wake and ignores unknown fields', async () => {
  const sessionManager = manager()
  const handlers = createDaemonSessionHandlers(sessionManager)
  await sessionManager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
  await expect(handlers.eventsAvailable({} as never, { sessionId: 335153 })).resolves.toEqual({
    status: 'accepted',
  })
  await expect(
    handlers.eventsAvailable({} as never, { sessionId: 335153, event: {} } as never),
  ).resolves.toEqual({ status: 'accepted' })
  await expect(handlers.eventsAvailable({} as never, { sessionId: 549306 })).rejects.toMatchObject({
    code: 'SessionNotFound',
  })
})
