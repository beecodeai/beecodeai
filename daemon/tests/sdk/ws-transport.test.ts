/**
 * 单元测试 — WsTransport (v4.2 RPC 化)
 *
 * v4.2 新行为：
 *  - subscribe(sessionId, lastSeq?, lastUUID?) → Promise<{firstAvailableSeq, status}>
 *  - unsubscribe(sessionId) → Promise<void>
 *  - 内部 wsCall<T>(type, payload, timeoutMs?) → Promise<T>
 *    生成 requestId、维护 inflight Map、超时拒绝、根据 *-response 帧匹配 resolve/reject
 *  - 删除 onSubscribed 回调（subscribe Promise 自身已带 result）
 *  - 断连：拒绝所有 inflight + queued，错误为 SdkTransportError
 *  - 重连后：caller（sdk-query.onStatus）自行触发新 subscribe Promise；transport 不自动重放
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkTransportError } from '../../src/client/errors'
import type { Logger } from '../../src/client/logger'
import { WsTransport } from '../../src/client/ws-transport'

// ─── Fake WebSocket ─────────────────────────────────────────────────

class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeWebSocket[] = []

  url: string
  readyState = FakeWebSocket.CONNECTING
  onopen: ((ev: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: Event) => void) | null = null
  onclose: ((ev: CloseEvent) => void) | null = null
  sent: string[] = []
  closeCalled = false

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(_code = 1000, _reason = ''): void {
    this.closeCalled = true
    this.readyState = FakeWebSocket.CLOSED
  }

  // 测试辅助：触发服务端事件
  fireOpen(): void {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.({} as Event)
  }

  fireMessage(payload: unknown): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
    this.onmessage?.({ data } as MessageEvent)
  }

  fireClose(code = 1000, reason = ''): void {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.({ code, reason } as CloseEvent)
  }

  // 取最后一帧（解 JSON）
  lastSent(): Record<string, unknown> | undefined {
    const raw = this.sent[this.sent.length - 1]
    if (raw === undefined) return undefined
    return JSON.parse(raw) as Record<string, unknown>
  }
}

const silentLogger: Logger = {
  trace: () => {
    /* noop */
  },
  debug: () => {
    /* noop */
  },
  info: () => {
    /* noop */
  },
  warn: () => {
    /* noop */
  },
  error: () => {
    /* noop */
  },
}

function makeTransport(opts: { reconnectEnabled?: boolean } = {}): {
  transport: WsTransport
  connectAndOpen: () => Promise<FakeWebSocket>
} {
  const transport = new WsTransport({
    url: 'ws://test',
    logger: silentLogger,
    reconnect: { enabled: opts.reconnectEnabled ?? false },
    heartbeat: { intervalMs: 999_999 },
  })

  const connectAndOpen = async (): Promise<FakeWebSocket> => {
    const p = transport.connect()
    // 取最新创建的 FakeWebSocket
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
    if (!ws) throw new Error('FakeWebSocket not created')
    ws.fireOpen()
    await p
    return ws
  }

  return { transport, connectAndOpen }
}

beforeEach(() => {
  FakeWebSocket.instances = []
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket
})

afterEach(() => {
  delete (globalThis as Partial<{ WebSocket: unknown }>).WebSocket
})

// ─── subscribe RPC ───────────────────────────────────────────────────

describe('WsTransport.subscribe (v4.2 RPC)', () => {
  it('sends subscribe frame with requestId and resolves on matching subscribe-response.ok', async () => {
    const { transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()

    const p = transport.subscribe('s-1', 0, 'uuid-x')

    expect(ws.sent.length).toBe(1)
    const frame = ws.lastSent()!
    expect(frame.type).toBe('subscribe')
    expect(frame.sessionId).toBe('s-1')
    expect(frame.lastSeq).toBe(0)
    expect(frame.lastUUID).toBe('uuid-x')
    expect(typeof frame.requestId).toBe('string')
    expect((frame.requestId as string).length).toBeGreaterThan(0)

    ws.fireMessage({
      type: 'subscribe-response',
      requestId: frame.requestId,
      ok: true,
      result: { firstAvailableSeq: 0, status: 'idle' },
    })

    await expect(p).resolves.toEqual({ firstAvailableSeq: 0, status: 'idle' })
  })

  it('omits lastSeq / lastUUID from frame when not provided', async () => {
    const { transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()

    const p = transport.subscribe('s-1')
    const frame = ws.lastSent()!
    expect(frame.lastSeq).toBeUndefined()
    expect(frame.lastUUID).toBeUndefined()

    ws.fireMessage({
      type: 'subscribe-response',
      requestId: frame.requestId,
      ok: true,
      result: { firstAvailableSeq: 0, status: 'turn-running' },
    })
    await expect(p).resolves.toEqual({ firstAvailableSeq: 0, status: 'turn-running' })
  })

  it('resolves with preparing status from subscribe-response', async () => {
    const { transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()

    const p = transport.subscribe('s-1')
    const frame = ws.lastSent()!

    ws.fireMessage({
      type: 'subscribe-response',
      requestId: frame.requestId,
      ok: true,
      result: { firstAvailableSeq: 0, status: 'preparing' },
    })
    await expect(p).resolves.toEqual({ firstAvailableSeq: 0, status: 'preparing' })
  })

  it('resolves with opening status from subscribe-response', async () => {
    const { transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()

    const p = transport.subscribe('s-1')
    const frame = ws.lastSent()!

    ws.fireMessage({
      type: 'subscribe-response',
      requestId: frame.requestId,
      ok: true,
      result: { firstAvailableSeq: 0, status: 'opening' },
    })
    await expect(p).resolves.toEqual({ firstAvailableSeq: 0, status: 'opening' })
  })

  it('rejects with SdkTransportError when subscribe-response.ok=false', async () => {
    const { transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()

    const p = transport.subscribe('ghost')
    const frame = ws.lastSent()!

    ws.fireMessage({
      type: 'subscribe-response',
      requestId: frame.requestId,
      ok: false,
      error: { code: 'SessionNotFound', message: 'Session not found: ghost' },
    })

    await expect(p).rejects.toThrow(SdkTransportError)
    await expect(p).rejects.toMatchObject({
      message: expect.stringContaining('SessionNotFound') as unknown as string,
    })
  })

  it('routes concurrent subscribe calls by requestId', async () => {
    const { transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()

    const p1 = transport.subscribe('s-1')
    const p2 = transport.subscribe('s-2')

    expect(ws.sent.length).toBe(2)
    const frame1 = JSON.parse(ws.sent[0]!) as Record<string, unknown>
    const frame2 = JSON.parse(ws.sent[1]!) as Record<string, unknown>
    expect(frame1.requestId).not.toBe(frame2.requestId)

    // 故意先回 s-2 的应答，再回 s-1
    ws.fireMessage({
      type: 'subscribe-response',
      requestId: frame2.requestId,
      ok: true,
      result: { firstAvailableSeq: 5, status: 'turn-running' },
    })
    ws.fireMessage({
      type: 'subscribe-response',
      requestId: frame1.requestId,
      ok: true,
      result: { firstAvailableSeq: 0, status: 'idle' },
    })

    await expect(p1).resolves.toEqual({ firstAvailableSeq: 0, status: 'idle' })
    await expect(p2).resolves.toEqual({ firstAvailableSeq: 5, status: 'turn-running' })
  })

  it('rejects with timeout when no response within timeoutMs', async () => {
    vi.useFakeTimers()
    try {
      const { transport, connectAndOpen } = makeTransport()
      const ws = await connectAndOpen()

      const p = transport.subscribe('s-1', undefined, undefined, { timeoutMs: 1000 })
      // 让 promise 注册 catch 后再快进，避免 unhandled rejection
      const settled = p.then(
        (v) => ({ ok: true as const, value: v }),
        (e) => ({ ok: false as const, error: e as Error }),
      )

      vi.advanceTimersByTime(1100)
      const r = await settled
      expect(r.ok).toBe(false)
      if (!r.ok) {
        expect(r.error).toBeInstanceOf(SdkTransportError)
        expect(r.error.message).toMatch(/timeout|timed out/i)
      }

      // 超时后即使收到迟到的应答也不应抛 unhandled
      const frame = JSON.parse(ws.sent[0]!) as Record<string, unknown>
      ws.fireMessage({
        type: 'subscribe-response',
        requestId: frame.requestId,
        ok: true,
        result: { firstAvailableSeq: 0, status: 'idle' },
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('queues subscribe when disconnected and flushes on connect', async () => {
    const { transport } = makeTransport()
    // 未连接调用 subscribe，期望 promise 待定
    const p = transport.subscribe('s-1')

    // 此时还未创建 WebSocket
    expect(FakeWebSocket.instances.length).toBe(0)

    const connectP = transport.connect()
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!
    ws.fireOpen()
    await connectP

    // 现在应该已经发出 subscribe 帧
    expect(ws.sent.length).toBe(1)
    const frame = ws.lastSent()!
    expect(frame.type).toBe('subscribe')
    expect(frame.sessionId).toBe('s-1')

    ws.fireMessage({
      type: 'subscribe-response',
      requestId: frame.requestId,
      ok: true,
      result: { firstAvailableSeq: 0, status: 'idle' },
    })
    await expect(p).resolves.toEqual({ firstAvailableSeq: 0, status: 'idle' })
  })

  it('rejects inflight subscribe on disconnect', async () => {
    const { transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()

    const p = transport.subscribe('s-1')

    // 服务端主动断开
    ws.fireClose(1006, 'abnormal')

    await expect(p).rejects.toThrow(SdkTransportError)
  })

  it('rejects queued subscribe on disconnect() before connect', async () => {
    const { transport } = makeTransport()
    const p = transport.subscribe('s-1')

    await transport.disconnect()

    await expect(p).rejects.toThrow(SdkTransportError)
  })
})

// ─── unsubscribe RPC ─────────────────────────────────────────────────

describe('WsTransport.unsubscribe (v4.2 RPC)', () => {
  it('sends unsubscribe frame with requestId and resolves on unsubscribe-response.ok', async () => {
    const { transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()

    const p = transport.unsubscribe('s-1')

    const frame = ws.lastSent()!
    expect(frame.type).toBe('unsubscribe')
    expect(frame.sessionId).toBe('s-1')
    expect(typeof frame.requestId).toBe('string')

    ws.fireMessage({
      type: 'unsubscribe-response',
      requestId: frame.requestId,
      ok: true,
    })

    await expect(p).resolves.toBeUndefined()
  })
})

// ─── handleMessage routing ───────────────────────────────────────────

describe('WsTransport.handleMessage routing', () => {
  it('still routes event frames to onEvent callbacks', async () => {
    const { transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()

    const events: unknown[] = []
    transport.onEvent((e) => events.push(e))

    ws.fireMessage({
      type: 'event',
      event: { type: 'SDKMessage', sessionId: 's-1', seq: 0, data: { type: 'assistant' } },
    })
    expect(events.length).toBe(1)
    expect((events[0] as { sessionId: string }).sessionId).toBe('s-1')
  })

  it('silently ignores response frames with unknown requestId', async () => {
    const { transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()

    expect(() => {
      ws.fireMessage({
        type: 'subscribe-response',
        requestId: 'never-issued',
        ok: true,
        result: { firstAvailableSeq: 0, status: 'idle' },
      })
    }).not.toThrow()

    // 后续合法 subscribe 仍可正常工作
    const p = transport.subscribe('s-1')
    const frame = ws.lastSent()!
    ws.fireMessage({
      type: 'subscribe-response',
      requestId: frame.requestId,
      ok: true,
      result: { firstAvailableSeq: 0, status: 'idle' },
    })
    await expect(p).resolves.toBeDefined()
  })

  it('silently ignores pong (no inflight match)', async () => {
    const { transport: _transport, connectAndOpen } = makeTransport()
    const ws = await connectAndOpen()
    expect(() => {
      ws.fireMessage({ type: 'pong' })
    }).not.toThrow()
  })
})

// ─── removed: onSubscribed ───────────────────────────────────────────

describe('WsTransport API surface (v4.2)', () => {
  it('does not expose onSubscribed (subscribe Promise carries the result)', () => {
    const { transport } = makeTransport()
    expect((transport as unknown as { onSubscribed?: unknown }).onSubscribed).toBeUndefined()
  })
})
