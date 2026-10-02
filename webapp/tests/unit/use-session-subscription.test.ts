import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors.js'
import type { SessionConfig } from '@/services/session-store-types.js'

const client = { subscribeSession: vi.fn(), unsubscribeSession: vi.fn() }
vi.mock('@/services/agent-client.js', () => ({ getClient: () => client }))
const { useSessionStore } = await import('@/services/session-store.js')
const { subscriptionRegistry } = await import('@/services/subscription-registry.js')
const { useSessionSubscription } = await import('@/pages/tasks/use-session-subscription.js')

const session = (id: string): SessionConfig => ({
  id,
  taskId: 't',
  agentId: 'a',
  computerId: 'c',
  desiredState: 'active',
  desiredReason: null,
  lastStatus: 'idle',
  lastStatusAt: null,
  createdAt: 1,
  updatedAt: 1,
  desiredEndedAt: null,
})

beforeEach(() => {
  vi.clearAllMocks()
  client.subscribeSession.mockResolvedValue(undefined)
  client.unsubscribeSession.mockResolvedValue(undefined)
  subscriptionRegistry.clear()
  useSessionStore.setState({
    sessions: {},
    messages: {},
    lastSeq: {},
    blocks: {},
    smContexts: {},
    loading: false,
    error: null,
  })
})

describe('useSessionSubscription relay-only lifecycle', () => {
  it('subscribes from zero without making an HTTP history request', async () => {
    const { result } = renderHook(() =>
      useSessionSubscription({ sessionId: 's', session: session('s'), taskId: 't' }),
    )
    await vi.waitFor(() => expect(result.current.relayState).toEqual({ kind: 'live' }))
    expect(client.subscribeSession).toHaveBeenCalledWith('s', { lastSeq: 0 })
  })

  it('uses the session-specific consumed sequence', async () => {
    useSessionStore.getState().setLastSeq('s', 12)
    renderHook(() => useSessionSubscription({ sessionId: 's', session: session('s'), taskId: 't' }))
    await vi.waitFor(() =>
      expect(client.subscribeSession).toHaveBeenCalledWith('s', { lastSeq: 12 }),
    )
  })

  it('keeps structured MessageStoreNotFound separate from successful zero messages', async () => {
    client.subscribeSession.mockRejectedValueOnce(new SdkError('gone', 0, 'MessageStoreNotFound'))
    const { result } = renderHook(() =>
      useSessionSubscription({ sessionId: 's', session: session('s'), taskId: 't' }),
    )
    await vi.waitFor(() =>
      expect(result.current.relayState).toEqual({
        kind: 'unavailable',
        reason: 'store-not-found',
        diagnostic: 'gone（错误码：MessageStoreNotFound）',
      }),
    )
  })

  it('unsubscribes the old session when switching', async () => {
    const { rerender } = renderHook(
      ({ id }) => useSessionSubscription({ sessionId: id, session: session(id), taskId: 't' }),
      { initialProps: { id: 'a' } },
    )
    await vi.waitFor(() =>
      expect(client.subscribeSession).toHaveBeenCalledWith('a', { lastSeq: 0 }),
    )
    rerender({ id: 'b' })
    await vi.waitFor(() => expect(client.unsubscribeSession).toHaveBeenCalledWith('a'))
    expect(client.subscribeSession).toHaveBeenCalledWith('b', { lastSeq: 0 })
  })

  it('explicit retry registers the same session again', async () => {
    client.subscribeSession
      .mockRejectedValueOnce(new Error('broken'))
      .mockResolvedValueOnce(undefined)
    const { result } = renderHook(() =>
      useSessionSubscription({ sessionId: 's', session: session('s'), taskId: 't' }),
    )
    await vi.waitFor(() => expect(result.current.relayState.kind).toBe('unavailable'))
    await act(async () => result.current.retryLoad())
    await vi.waitFor(() => expect(result.current.relayState).toEqual({ kind: 'live' }))
    expect(client.subscribeSession).toHaveBeenCalledTimes(2)
  })
})
