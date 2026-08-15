/** Frame-level acceptance for the Server Session Message relay contract. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket as NodeWebSocket } from 'ws'
import type { Logger } from '@/lib/sdk/logger.js'
import { WsTransport } from '@/lib/sdk/ws-transport.js'
import { handleSessionEvent } from '@/services/session-events.js'
import { useSessionStore } from '@/services/session-store.js'
import { type SessionRelayState, subscriptionRegistry } from '@/services/subscription-registry.js'
import { FakeRelayServer } from '../../helpers/fake-relay-ws.js'

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}

const waitFor = async (predicate: () => boolean, message: string): Promise<void> => {
  const deadline = Date.now() + 2_000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function relayClient(transport: WsTransport) {
  return {
    subscribeSession: (sessionId: string, options: { lastSeq: number }) =>
      transport.subscribe(sessionId, options.lastSeq, { timeoutMs: 1_000 }),
    unsubscribeSession: (sessionId: string) =>
      transport.unsubscribe(sessionId, { timeoutMs: 1_000 }),
  }
}

describe('Session relay over real WebSocket frames', () => {
  let server: FakeRelayServer
  let transport: WsTransport

  beforeEach(async () => {
    vi.stubGlobal('WebSocket', NodeWebSocket)
    useSessionStore.setState({ messages: {}, lastSeq: {}, blocks: {}, smContexts: {} })
    subscriptionRegistry.clear()
    server = await FakeRelayServer.start()
    transport = new WsTransport({
      url: server.url,
      logger,
      reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 10 },
      heartbeat: { intervalMs: 0, pongTimeoutMs: 0 },
    })
    transport.onEvent(handleSessionEvent)
    let connectedOnce = false
    transport.onStatus((status) => {
      if (status !== 'connected') {
        if (connectedOnce) subscriptionRegistry.interruptAll()
        return
      }
      if (connectedOnce) void subscriptionRegistry.resumeAll()
      connectedOnce = true
    })
    await transport.connect()
  })

  afterEach(async () => {
    subscriptionRegistry.clear()
    await transport.disconnect()
    await server.stop()
    vi.unstubAllGlobals()
  })

  it('isolates A/B replay and live frames and deduplicates replay/live overlap', async () => {
    server.setReplay('a', [
      { type: 'UserPrompt', sessionId: 'a', seq: 1, data: { text: 'a replay' } },
      { type: 'UserPrompt', sessionId: 'a', seq: 2, data: { text: 'a overlap' } },
    ])
    server.setReplay('b', [
      { type: 'UserPrompt', sessionId: 'b', seq: 1, data: { text: 'b replay' } },
    ])
    const client = relayClient(transport)
    await Promise.all([
      subscriptionRegistry.register({
        sessionId: 'a',
        getLastSeq: () => useSessionStore.getState().lastSeq.a ?? 0,
        onState: vi.fn(),
        client,
      }),
      subscriptionRegistry.register({
        sessionId: 'b',
        getLastSeq: () => useSessionStore.getState().lastSeq.b ?? 0,
        onState: vi.fn(),
        client,
      }),
    ])
    server.live({ type: 'UserPrompt', sessionId: 'a', seq: 2, data: { text: 'duplicate' } })
    server.live({ type: 'UserPrompt', sessionId: 'b', seq: 2, data: { text: 'b live' } })
    server.live({ type: 'UserPrompt', sessionId: 'a', seq: 3, data: { text: 'a live' } })
    await waitFor(
      () =>
        useSessionStore.getState().lastSeq.a === 3 && useSessionStore.getState().lastSeq.b === 2,
      'live frames',
    )

    expect(
      server.subscribeFrames.map(({ sessionId, lastSeq }) => ({ sessionId, lastSeq })),
    ).toEqual([
      { sessionId: 'a', lastSeq: 0 },
      { sessionId: 'b', lastSeq: 0 },
    ])
    expect(useSessionStore.getState().messages.a).toHaveLength(3)
    expect(useSessionStore.getState().messages.b).toHaveLength(2)
  })

  it('resubscribes only registered sessions with independent watermarks after a disconnect window', async () => {
    server.setReplay('a', [{ type: 'UserPrompt', sessionId: 'a', seq: 1, data: { text: 'a1' } }])
    server.setReplay('b', [{ type: 'UserPrompt', sessionId: 'b', seq: 4, data: { text: 'b4' } }])
    const client = relayClient(transport)
    await subscriptionRegistry.register({
      sessionId: 'a',
      getLastSeq: () => useSessionStore.getState().lastSeq.a ?? 0,
      onState: vi.fn(),
      client,
    })
    await subscriptionRegistry.register({
      sessionId: 'b',
      getLastSeq: () => useSessionStore.getState().lastSeq.b ?? 0,
      onState: vi.fn(),
      client,
    })
    await subscriptionRegistry.unregister('a')
    server.setReplay('a', [
      { type: 'UserPrompt', sessionId: 'a', seq: 2, data: { text: 'a window' } },
    ])
    server.setReplay('b', [
      { type: 'UserPrompt', sessionId: 'b', seq: 5, data: { text: 'b window' } },
      { type: 'UserPrompt', sessionId: 'b', seq: 6, data: { text: 'b overlap' } },
    ])
    server.disconnectClients()
    await waitFor(() => server.connectionCount >= 2, 'transport reconnect')
    await waitFor(
      () => server.subscribeFrames.some((frame) => frame.sessionId === 'b' && frame.lastSeq === 4),
      'B resume',
    )
    server.live({ type: 'UserPrompt', sessionId: 'b', seq: 6, data: { text: 'duplicate' } })
    server.live({ type: 'UserPrompt', sessionId: 'b', seq: 7, data: { text: 'b live' } })
    await waitFor(() => useSessionStore.getState().lastSeq.b === 7, 'B post-reconnect live')

    expect(server.subscribeFrames.filter((frame) => frame.sessionId === 'a')).toHaveLength(1)
    expect(server.unsubscribeFrames).toContain('a')
    expect(useSessionStore.getState().lastSeq.a).toBe(1)
    expect(useSessionStore.getState().messages.b).toHaveLength(4)
  })

  it.each([
    ['MessageStoreNotFound', 'store-not-found'],
    ['ComputerOffline', 'computer-offline'],
    ['ComputerDeleted', 'computer-deleted'],
  ] as const)(
    'routes %s subscribe response without turning it into an empty success',
    async (code, reason) => {
      server.setError('broken', code)
      const states: SessionRelayState[] = []
      await subscriptionRegistry.register({
        sessionId: 'broken',
        getLastSeq: () => 0,
        onState: (state) => states.push(state),
        client: relayClient(transport),
      })
      expect(states.at(-1)).toMatchObject({
        kind: 'unavailable',
        reason,
        diagnostic: `${code}: fake ${code}`,
      })
      expect(useSessionStore.getState().messages.broken).toBeUndefined()
    },
  )

  it('distinguishes a successful zero-message subscription', async () => {
    const states: SessionRelayState[] = []
    await subscriptionRegistry.register({
      sessionId: 'empty',
      getLastSeq: () => 0,
      onState: (state) => states.push(state),
      client: relayClient(transport),
    })
    expect(states.at(-1)).toEqual({ kind: 'live' })
    expect(useSessionStore.getState().messages.empty).toBeUndefined()
  })
})
