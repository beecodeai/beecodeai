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
    subscribeSession: (sessionId: number, options: { lastSeq: number }) =>
      transport.subscribe(sessionId, options.lastSeq, { timeoutMs: 1_000 }),
    unsubscribeSession: (sessionId: number) =>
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
      credentialProvider: async () => 'test-human-session',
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
    server.setReplay(101, [
      { type: 'UserPrompt', sessionId: 101, seq: 1, data: { text: 'a replay' } },
      { type: 'UserPrompt', sessionId: 101, seq: 2, data: { text: 'a overlap' } },
    ])
    server.setReplay(102, [
      { type: 'UserPrompt', sessionId: 102, seq: 1, data: { text: 'b replay' } },
    ])
    const client = relayClient(transport)
    await Promise.all([
      subscriptionRegistry.register({
        sessionId: 101,
        getLastSeq: () => useSessionStore.getState().lastSeq[101] ?? 0,
        onState: vi.fn(),
        client,
      }),
      subscriptionRegistry.register({
        sessionId: 102,
        getLastSeq: () => useSessionStore.getState().lastSeq[102] ?? 0,
        onState: vi.fn(),
        client,
      }),
    ])
    server.live({ type: 'UserPrompt', sessionId: 101, seq: 2, data: { text: 'duplicate' } })
    server.live({ type: 'UserPrompt', sessionId: 102, seq: 2, data: { text: 'b live' } })
    server.live({ type: 'UserPrompt', sessionId: 101, seq: 3, data: { text: 'a live' } })
    await waitFor(
      () =>
        useSessionStore.getState().lastSeq[101] === 3 &&
        useSessionStore.getState().lastSeq[102] === 2,
      'live frames',
    )

    expect(
      server.subscribeFrames.map(({ sessionId, lastSeq }) => ({ sessionId, lastSeq })),
    ).toEqual([
      { sessionId: 101, lastSeq: 0 },
      { sessionId: 102, lastSeq: 0 },
    ])
    expect(useSessionStore.getState().messages[101]).toHaveLength(3)
    expect(useSessionStore.getState().messages[102]).toHaveLength(2)
  })

  it('resubscribes only registered sessions with independent watermarks after a disconnect window', async () => {
    server.setReplay(101, [{ type: 'UserPrompt', sessionId: 101, seq: 1, data: { text: 'a1' } }])
    server.setReplay(102, [{ type: 'UserPrompt', sessionId: 102, seq: 4, data: { text: 'b4' } }])
    const client = relayClient(transport)
    await subscriptionRegistry.register({
      sessionId: 101,
      getLastSeq: () => useSessionStore.getState().lastSeq[101] ?? 0,
      onState: vi.fn(),
      client,
    })
    await subscriptionRegistry.register({
      sessionId: 102,
      getLastSeq: () => useSessionStore.getState().lastSeq[102] ?? 0,
      onState: vi.fn(),
      client,
    })
    await subscriptionRegistry.unregister(101)
    server.setReplay(101, [
      { type: 'UserPrompt', sessionId: 101, seq: 2, data: { text: 'a window' } },
    ])
    server.setReplay(102, [
      { type: 'UserPrompt', sessionId: 102, seq: 5, data: { text: 'b window' } },
      { type: 'UserPrompt', sessionId: 102, seq: 6, data: { text: 'b overlap' } },
    ])
    server.disconnectClients()
    await waitFor(() => server.connectionCount >= 2, 'transport reconnect')
    await waitFor(
      () => server.subscribeFrames.some((frame) => frame.sessionId === 102 && frame.lastSeq === 4),
      'B resume',
    )
    server.live({ type: 'UserPrompt', sessionId: 102, seq: 6, data: { text: 'duplicate' } })
    server.live({ type: 'UserPrompt', sessionId: 102, seq: 7, data: { text: 'b live' } })
    await waitFor(() => useSessionStore.getState().lastSeq[102] === 7, 'B post-reconnect live')

    expect(server.subscribeFrames.filter((frame) => frame.sessionId === 101)).toHaveLength(1)
    expect(server.unsubscribeFrames).toContain(101)
    expect(useSessionStore.getState().lastSeq[101]).toBe(1)
    expect(useSessionStore.getState().messages[102]).toHaveLength(4)
  })

  it.each([
    ['MessageStoreNotFound', 'store-not-found'],
    ['ComputerOffline', 'computer-offline'],
    ['ComputerDeleted', 'computer-deleted'],
  ] as const)(
    'routes %s subscribe response without turning it into an empty success',
    async (code, reason) => {
      server.setError(103, code)
      const states: SessionRelayState[] = []
      await subscriptionRegistry.register({
        sessionId: 103,
        getLastSeq: () => 0,
        onState: (state) => states.push(state),
        client: relayClient(transport),
      })
      expect(states.at(-1)).toMatchObject({
        kind: 'unavailable',
        reason,
        diagnostic: `fake ${code}（错误码：${code}）`,
      })
      expect(useSessionStore.getState().messages[103]).toBeUndefined()
    },
  )

  it('distinguishes a successful zero-message subscription', async () => {
    const states: SessionRelayState[] = []
    await subscriptionRegistry.register({
      sessionId: 104,
      getLastSeq: () => 0,
      onState: (state) => states.push(state),
      client: relayClient(transport),
    })
    expect(states.at(-1)).toEqual({ kind: 'live' })
    expect(useSessionStore.getState().messages[104]).toBeUndefined()
  })
})
