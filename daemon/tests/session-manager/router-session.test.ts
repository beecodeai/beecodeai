import { describe, expect, it, vi } from 'vitest'
import { createRouter } from '../../src/router-setup'
import { makeHandlerCtx } from '../../src/rpc'
import { SessionManager } from '../../src/session-manager/session-manager'
import { Methods } from '../../src/wire/methods'

const ctx = makeHandlerCtx({} as never, 'request')

describe('daemon session router', () => {
  it('registers canonical three-segment session routes only when a SessionManager is composed', async () => {
    const manager = new SessionManager({ prepare: vi.fn(() => new Promise(() => undefined)) })
    const router = createRouter({ sessionManager: manager })
    expect(router.has(Methods.session.ensure)).toBe(true)
    expect(router.has(Methods.session.stop)).toBe(true)
    expect(router.has(Methods.session.status)).toBe(true)
    expect(router.has(Methods.session.eventsAvailable)).toBe(true)
    await expect(
      router.dispatch(ctx, Methods.session.ensure, {
        sessionId: 335153,
        taskId: 1013,
        agentId: 603396,
      }),
    ).resolves.toEqual({ status: 'accepted', lastStatus: 'preparing', disposition: 'started' })
    await expect(
      router.dispatch(ctx, Methods.session.status, { sessionIds: [335153] }),
    ).resolves.toMatchObject({
      sessions: [
        {
          checkpoint: null,
        },
      ],
    })
  })
})
