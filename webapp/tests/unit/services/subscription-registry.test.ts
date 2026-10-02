import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors.js'
import { subscriptionRegistry } from '@/services/subscription-registry.js'

const client = {
  subscribeSession: vi.fn(),
  unsubscribeSession: vi.fn(),
}

beforeEach(() => {
  vi.clearAllMocks()
  client.subscribeSession.mockResolvedValue(undefined)
  client.unsubscribeSession.mockResolvedValue(undefined)
  subscriptionRegistry.clear()
})

describe('Session relay subscription registry', () => {
  it('subscribes with the session-specific last sequence and reports live', async () => {
    const states: unknown[] = []
    await subscriptionRegistry.register({
      sessionId: 'session-1',
      getLastSeq: () => 17,
      onState: (state) => states.push(state),
      client,
    })
    expect(client.subscribeSession).toHaveBeenCalledWith('session-1', { lastSeq: 17 })
    expect(states).toEqual([{ kind: 'subscribing' }, { kind: 'live' }])
  })

  it('resumes multiple sessions independently after an interruption', async () => {
    const a: unknown[] = []
    const b: unknown[] = []
    await subscriptionRegistry.register({
      sessionId: 'a',
      getLastSeq: () => 4,
      onState: (s) => a.push(s),
      client,
    })
    await subscriptionRegistry.register({
      sessionId: 'b',
      getLastSeq: () => 9,
      onState: (s) => b.push(s),
      client,
    })
    client.subscribeSession.mockClear()

    subscriptionRegistry.interruptAll()
    await subscriptionRegistry.resumeAll()

    expect(a).toContainEqual({ kind: 'interrupted' })
    expect(b).toContainEqual({ kind: 'interrupted' })
    expect(client.subscribeSession.mock.calls).toEqual([
      ['a', { lastSeq: 4 }],
      ['b', { lastSeq: 9 }],
    ])
  })

  it('does not resurrect a session cancelled while subscribe is pending', async () => {
    let finish!: () => void
    client.subscribeSession.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)))
    const register = subscriptionRegistry.register({
      sessionId: 'a',
      getLastSeq: () => 0,
      onState: vi.fn(),
      client,
    })
    const unregister = subscriptionRegistry.unregister('a')
    finish()
    await register
    await unregister
    expect(subscriptionRegistry.hasSession('a')).toBe(false)
    expect(client.unsubscribeSession).toHaveBeenCalledWith('a')
  })

  it('does not let a superseded subscribe completion unsubscribe the replacement', async () => {
    let finishOld!: () => void
    client.subscribeSession
      .mockReturnValueOnce(new Promise<void>((resolve) => (finishOld = resolve)))
      .mockResolvedValueOnce(undefined)
    const oldRegistration = subscriptionRegistry.register({
      sessionId: 'a',
      getLastSeq: () => 0,
      onState: vi.fn(),
      client,
    })
    await subscriptionRegistry.register({
      sessionId: 'a',
      getLastSeq: () => 5,
      onState: vi.fn(),
      client,
    })
    client.unsubscribeSession.mockClear()
    finishOld()
    await oldRegistration
    expect(client.unsubscribeSession).not.toHaveBeenCalled()
    expect(subscriptionRegistry.hasSession('a')).toBe(true)
  })

  it.each([
    ['MessageStoreNotFound', 'store-not-found'],
    ['ComputerOffline', 'computer-offline'],
    ['ComputerDeleted', 'computer-deleted'],
  ] as const)('maps %s to %s without parsing the message', async (code, reason) => {
    client.subscribeSession.mockRejectedValueOnce(new SdkError('arbitrary', 0, code))
    const states: unknown[] = []
    await subscriptionRegistry.register({
      sessionId: 'a',
      getLastSeq: () => 0,
      onState: (s) => states.push(s),
      client,
    })
    expect(states.at(-1)).toEqual({
      kind: 'unavailable',
      reason,
      diagnostic: 'arbitrary（错误码：' + code + '）',
    })
  })
})
