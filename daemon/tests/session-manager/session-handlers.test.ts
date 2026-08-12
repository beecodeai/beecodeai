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
      handlers.ensure({} as never, { session_id: 's1', task_id: 't1', agent_id: 'a1' }),
    ).resolves.toEqual({ status: 'accepted', last_status: 'preparing' })
    await expect(
      handlers.ensure(
        {} as never,
        { session_id: 's1', task_id: 't1', agent_id: 'a1', extra: true } as never,
      ),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
    await expect(
      handlers.stop({} as never, { session_id: 'missing', reason: 'close' }),
    ).resolves.toEqual({ status: 'already_stopped' })
  })

  it('implements batch status omission, explicit empty and unknown ID semantics', async () => {
    const sessionManager = manager()
    const handlers = createDaemonSessionHandlers(sessionManager)
    await sessionManager.ensure({ session_id: 'b', task_id: 't1', agent_id: 'a1' })
    await sessionManager.ensure({ session_id: 'a', task_id: 't2', agent_id: 'a2' })
    await expect(handlers.status({} as never, {})).resolves.toEqual({
      sessions: [
        { session_id: 'a', runtime_present: false, last_status: 'preparing' },
        { session_id: 'b', runtime_present: false, last_status: 'preparing' },
      ],
    })
    await expect(handlers.status({} as never, { session_ids: [] })).resolves.toEqual({
      sessions: [],
    })
    await expect(handlers.status({} as never, { session_ids: ['missing'] })).resolves.toEqual({
      sessions: [{ session_id: 'missing', runtime_present: false, last_status: 'not_running' }],
    })
  })
})

it('strictly accepts events-available as a stateless wake', async () => {
  const sessionManager = manager()
  const handlers = createDaemonSessionHandlers(sessionManager)
  await sessionManager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
  await expect(handlers.eventsAvailable({} as never, { session_id: 's1' })).resolves.toEqual({
    accepted: true,
  })
  await expect(
    handlers.eventsAvailable({} as never, { session_id: 's1', event: {} } as never),
  ).rejects.toMatchObject({ code: 'InvalidParams' })
  await expect(
    handlers.eventsAvailable({} as never, { session_id: 'missing' }),
  ).rejects.toMatchObject({ code: 'SessionNotFound' })
})
