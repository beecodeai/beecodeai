/**
 * 单元测试 — handlers/ws-stream (v4.3)
 *
 * v4.3: subscribe-first pattern with store-based replay.
 * Buffer is live broadcast relay; no more events[] or getAfterSeq.
 */

import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'
import { broadcastToAll, handleStreamWebSocket } from '../../src/handlers/ws-stream'
import type { IRuntimeSession } from '../../src/runtime/interface'
import { SessionRegistry } from '../../src/session/registry'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
}))

vi.mock('../../src/db/sessions', () => ({
  getSession: mocks.getSession,
}))
vi.mock('../../src/db/database', () => ({
  getDatabase: vi.fn(() => ({})),
}))

const WS_OPEN = 1

class FakeWebSocket extends EventEmitter {
  readyState = WS_OPEN
  sent: unknown[] = []
  constructor() {
    super()
    this.send = vi.fn((data: string) => {
      this.sent.push(JSON.parse(data))
    })
  }
  recv(frame: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(frame)))
  }
  closeConn(): void {
    this.readyState = 3
    this.emit('close')
  }
}

function makeReq(): IncomingMessage {
  return { socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage
}

function makeFakeRuntimeSession(): IRuntimeSession {
  let done = false
  let resolveWait: (() => void) | null = null
  const messages = (async function* () {
    while (!done) {
      await new Promise<void>((r) => {
        resolveWait = r
      })
    }
  })()
  return {
    sessionId: 'rs1',
    messages: () => messages,
    interrupt: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(() => {
      done = true
      resolveWait?.()
    }),
  } as unknown as IRuntimeSession
}

function setupRegistry(sessionId = 's1') {
  const registry = new SessionRegistry()
  registry.openSession({ sessionId, runtimeSession: makeFakeRuntimeSession() })
  return registry
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSession.mockReturnValue(undefined)
})

// ═══ subscribe RPC ═══════════════════════════════════════════

describe('handleStreamWebSocket — subscribe', () => {
  it('fails the active session closed when its readonly reader fails during replay', async () => {
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ onSessionDead })
    const entry = registry.openSession({
      sessionId: 's1',
      runtimeSession: makeFakeRuntimeSession(),
    })
    const readerError = new Error('SQLITE_IOERR')
    const reader = {
      listNormalizedAfter: vi.fn(() => {
        throw readerError
      }),
      close: vi.fn(),
    }
    entry.messageReader = reader as never
    mocks.getSession.mockReturnValue({ id: 's1', task_id: 't1' })

    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1' })

    await vi.waitFor(() =>
      expect(ws.sent).toContainEqual({
        type: 'subscribe-response',
        requestId: 'r1',
        ok: false,
        error: { code: 'InternalError', message: 'Failed to read message store: SQLITE_IOERR' },
      }),
    )
    expect(registry.get('s1')).toBeUndefined()
    expect(reader.close).toHaveBeenCalledOnce()
    expect(onSessionDead).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        code: 'MESSAGE_PROJECTION_FAILED',
        message: expect.stringContaining('SQLITE_IOERR'),
      }),
    )
  })

  it('does not push after unsubscribe', () => {
    const registry = setupRegistry('s1')
    const buffer = registry.get('s1')!.buffer
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1' })
    ws.recv({ type: 'unsubscribe', requestId: 'r2', sessionId: 's1' })

    buffer.broadcast({
      seq: 1,
      sessionId: 's1',
      timestamp: Date.now(),
      event: { kind: 'sdk', data: { type: 'result' } as unknown as SDKMessage },
    })
    expect(ws.sent.length).toBe(2) // subscribe-response + unsubscribe-response
  })

  it('does not push after ws close', () => {
    const registry = setupRegistry('s1')
    const buffer = registry.get('s1')!.buffer
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1' })
    const before = ws.sent.length

    ws.closeConn()
    buffer.broadcast({
      seq: 1,
      sessionId: 's1',
      timestamp: Date.now(),
      event: { kind: 'sdk', data: { type: 'result' } as unknown as SDKMessage },
    })
    expect(ws.sent.length).toBe(before)
  })
})

// ═══ ping / pong / garbage ════════════════════════════════════

describe('handleStreamWebSocket — ping/pong/garbage', () => {
  it('replies pong on ping', () => {
    const registry = setupRegistry('s1')
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'ping' })
    expect(ws.sent).toEqual([{ type: 'pong' }])
  })

  it('silently ignores unparseable frames', () => {
    const registry = setupRegistry('s1')
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.emit('message', Buffer.from('not json'))
    expect(ws.sent).toEqual([])
  })

  it('silently ignores unknown frame types', () => {
    const registry = setupRegistry('s1')
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'bogus', sessionId: 's1' })
    expect(ws.sent).toEqual([])
  })

  it('silently ignores subscribe without requestId', () => {
    const registry = setupRegistry('s1')
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', sessionId: 's1' })
    expect(ws.sent).toEqual([])
  })
})

// ═══ global-event broadcast ═══════════════════════════════════

describe('handleStreamWebSocket — global-event broadcast', () => {
  it('sends global-event frame to all connected WS clients', () => {
    const registry = setupRegistry('s1')
    const ws1 = new FakeWebSocket()
    const ws2 = new FakeWebSocket()
    handleStreamWebSocket(ws1 as unknown as WebSocket, makeReq(), registry)
    handleStreamWebSocket(ws2 as unknown as WebSocket, makeReq(), registry)

    broadcastToAll({ type: 'task.created', task: { id: 'repo1_1' } as any })

    expect(ws1.sent.length).toBe(1)
    expect(ws1.sent[0]).toMatchObject({
      type: 'global-event',
      event: { type: 'task.created' },
    })
    expect(ws2.sent.length).toBe(1)
  })

  it('stops sending to disconnected WS clients', () => {
    const registry = setupRegistry('s1')
    const ws1 = new FakeWebSocket()
    const ws2 = new FakeWebSocket()
    handleStreamWebSocket(ws1 as unknown as WebSocket, makeReq(), registry)
    handleStreamWebSocket(ws2 as unknown as WebSocket, makeReq(), registry)
    ws1.closeConn()

    broadcastToAll({ type: 'session.updated', session: { id: 's2' } as any })
    expect(ws1.sent.length).toBe(0)
    expect(ws2.sent.length).toBe(1)
  })
})
