/**
 * WsTransport 单元测试 — wire protocol v4.2（RPC 化）
 *
 * 测试意图：验证 WsTransport 在 v4.2 RPC 模式下的：
 * - subscribe / unsubscribe 返回 Promise，请求帧带 requestId
 * - subscribe-response / unsubscribe-response 按 requestId 路由到对应 Promise
 * - ok:true 时 resolve(result)；unsubscribe-response 无 result 时 resolve(undefined)
 * - ok:false 时 reject 为 SdkError（code/message 来自 error 字段）
 * - 未连接时 wsCall 入 pendingCalls，连接建立后 flush
 * - 超时后 Promise reject 并从 inflight 删除
 * - 断连时所有 inflight 与 pendingCalls 被 reject
 * - 未知 requestId 的 response 帧静默丢弃
 * - 多个并发 inflight 按 requestId 严格路由不串台
 * - event / pong / 非法 JSON / 未知 type 的分发
 * - 重连：指数退避调度、attempts 归零
 * - 心跳：连接后定时发 ping
 * - connect/disconnect 生命周期与 status 流转
 *
 * 全局 WebSocket 被 mock；使用 vi.useFakeTimers() 测试退避/心跳/超时。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionStatus, StreamEvent } from '@/lib/schemas/index.js'
import type { Logger } from '@/lib/sdk/logger.js'
import type { SubscribeResult } from '@/lib/sdk/ws-transport.js'
import { WsTransport as RealWsTransport } from '@/lib/sdk/ws-transport.js'

// ─── MockWebSocket ────────────────────────────────────────────────────

const READY_CONNECTING = 0
const READY_OPEN = 1
const READY_CLOSING = 2
const READY_CLOSED = 3

class MockWebSocket {
  static instances: MockWebSocket[] = []
  static constructError: Error | null = null
  static CONNECTING = READY_CONNECTING
  static OPEN = READY_OPEN
  static CLOSING = READY_CLOSING
  static CLOSED = READY_CLOSED

  url: string
  protocols: string[]
  readyState = READY_CONNECTING
  sent: string[] = []
  onopen: ((ev?: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev?: Event) => void) | null = null
  onclose: ((ev: CloseEvent) => void) | null = null
  closeCalls: { code?: number; reason?: string }[] = []

  constructor(url: string, protocols: string[] = []) {
    if (MockWebSocket.constructError) {
      const error = MockWebSocket.constructError
      MockWebSocket.constructError = null
      throw error
    }
    this.url = url
    this.protocols = protocols
    MockWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException('invalid code', 'InvalidAccessError')
    }
    this.closeCalls.push({ code, reason })
    this.readyState = READY_CLOSED
  }

  // ── helpers used by tests ──
  open(): void {
    this.readyState = READY_OPEN
    this.onopen?.(new Event('open'))
  }

  message(data: unknown): void {
    const raw = typeof data === 'string' ? data : JSON.stringify(data)
    this.onmessage?.(new MessageEvent('message', { data: raw }))
  }

  errorEvent(): void {
    this.onerror?.(new Event('error'))
  }

  closeEvent(code = 1006, reason = ''): void {
    this.readyState = READY_CLOSED
    this.onclose?.(new CloseEvent('close', { code, reason }))
  }
}

function makeLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  }
}

// 等微任务清空（fake timers 下 promise resolve 不会自动 flush）
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

// 取出已发送消息中解析后的 JSON
function sentJson(ws: MockWebSocket): Array<Record<string, unknown>> {
  return ws.sent.map((s) => JSON.parse(s) as Record<string, unknown>)
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

// ─── Setup / Teardown ─────────────────────────────────────────────────

beforeEach(() => {
  MockWebSocket.instances = []
  MockWebSocket.constructError = null
  vi.stubGlobal('WebSocket', MockWebSocket)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const URL = 'ws://localhost:9999/ws'

const immediateCredentialProvider =
  (token = 'test-token'): (() => Promise<string | null>) =>
  () =>
    ({
      // biome-ignore lint/suspicious/noThenProperty: intentional synchronous PromiseLike for legacy lifecycle assertions.
      then: (resolve: (value: string) => unknown) => {
        try {
          return Promise.resolve(resolve(token))
        } catch (cause) {
          return Promise.reject(cause)
        }
      },
    }) as Promise<string | null>

class WsTransport extends RealWsTransport {
  constructor(config: ConstructorParameters<typeof RealWsTransport>[0]) {
    super({ credentialProvider: immediateCredentialProvider(), ...config })
  }
}

// 建立一个已连接的 transport + 其底层 ws
async function connected(
  cfg?: Partial<ConstructorParameters<typeof WsTransport>[0]>,
): Promise<{ t: WsTransport; ws: MockWebSocket; logger: Logger }> {
  const logger = cfg?.logger ?? makeLogger()
  const t = new WsTransport({ url: URL, logger, reconnect: { enabled: false }, ...cfg })
  const p = t.connect()
  const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1]
  ws.open()
  await p
  return { t, ws, logger }
}

// ─── Tests ────────────────────────────────────────────────────────────

describe('WsTransport — 连接生命周期', () => {
  it('connect() 后 status 从 disconnected → connecting → connected', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })
    const states: ConnectionStatus[] = []
    t.onStatus((s) => states.push(s))

    expect(t.status).toBe('disconnected')

    const p = t.connect()
    expect(t.status).toBe('connecting')

    const ws = MockWebSocket.instances[0]
    expect(ws.protocols).toEqual(['beecodeai.session', 'beecodeai.token.test-token'])
    ws.open()
    await p

    expect(t.status).toBe('connected')
    expect(states).toContain('connecting')
    expect(states).toContain('connected')
  })

  it('WS URL 带 requestId，且连接日志 ctx 带同一 requestId', async () => {
    const { ws, logger } = await connected({ logger: makeLogger() })
    const url = new globalThis.URL(ws.url)
    const requestId = url.searchParams.get('requestId')
    expect(url.pathname).toBe('/ws')
    expect(requestId).toMatch(/^app-/)
    const started = vi
      .mocked(logger.info)
      .mock.calls.find(([message]) => message === 'WS attempt started')
    expect(started?.[1]).toMatchObject({ requestId })
  })

  it('disconnect() 后 status 变为 disconnected 并调用 ws.close', async () => {
    const { t, ws } = await connected()
    await t.disconnect()
    expect(t.status).toBe('disconnected')
    expect(ws.closeCalls).toHaveLength(1)
    expect(ws.closeCalls[0].code).toBe(1000)
  })

  it('连接失败（onclose 在 connect 之前）promise reject 为 NetworkError', async () => {
    const onHandshakeRejected = vi.fn()
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: false },
      onHandshakeRejected,
    })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.closeEvent(1006, 'failed')
    await expect(p).rejects.toMatchObject({ code: 'NetworkError', status: 0 })
    expect(onHandshakeRejected).toHaveBeenCalledOnce()
    expect(t.status).toBe('disconnected')
  })

  it('已连接时再调用 connect() 直接 resolve，不创建新 WebSocket', async () => {
    const { t } = await connected()
    await t.connect()
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('重连 generation 会重新读取 token 并使用新的认证 subprotocol', async () => {
    let token = 'token-one'
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: false },
      credentialProvider: () => immediateCredentialProvider(token)() as Promise<string>,
    })
    const first = t.connect()
    MockWebSocket.instances[0].open()
    await first

    token = 'token-two'
    const second = t.reconnectNow('foreground')
    expect(MockWebSocket.instances[1].protocols).toEqual([
      'beecodeai.session',
      'beecodeai.token.token-two',
    ])
    MockWebSocket.instances[1].open()
    await second
  })

  it('握手超过 connectTimeoutMs 后结束本次 attempt 并进入自动重连', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: true, baseDelayMs: 100 },
      connectTimeoutMs: 8000,
    })

    const promise = t.connect()
    const rejection = expect(promise).rejects.toMatchObject({ code: 'Timeout' })
    expect(t.status).toBe('connecting')

    await vi.advanceTimersByTimeAsync(7999)
    expect(t.status).toBe('connecting')

    await vi.advanceTimersByTimeAsync(1)
    await rejection
    expect(t.status).toBe('reconnecting')

    await vi.advanceTimersByTimeAsync(100)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('非 initial（retry）握手超过 attemptTimeoutMs 后结束并进入退避重连', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const logger = makeLogger()
    const { t, ws } = await connected({
      logger,
      reconnect: { enabled: true, baseDelayMs: 100 },
      connectTimeoutMs: 8000,
      attemptTimeoutMs: 3000,
    })

    ws.closeEvent(1006, 'lost')
    expect(t.status).toBe('reconnecting')

    await vi.advanceTimersByTimeAsync(100)
    expect(MockWebSocket.instances).toHaveLength(2)
    const retry = MockWebSocket.instances[1]

    await vi.advanceTimersByTimeAsync(2999)
    expect(retry.closeCalls).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(logger.warn).toHaveBeenCalledWith(
      'WS attempt timed out',
      expect.objectContaining({ origin: 'retry', timeoutMs: 3000 }),
    )
  })

  it('foreground attempt 同样走 attemptTimeoutMs', async () => {
    vi.useFakeTimers()
    const logger = makeLogger()
    const { t } = await connected({
      logger,
      reconnect: { enabled: false },
      connectTimeoutMs: 8000,
      attemptTimeoutMs: 3000,
    })

    const recovery = t.reconnectNow('foreground')
    recovery.catch(() => undefined)
    expect(t.status).toBe('reconnecting')
    const foreground = MockWebSocket.instances[1]

    await vi.advanceTimersByTimeAsync(2999)
    expect(foreground.closeCalls).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(logger.warn).toHaveBeenCalledWith(
      'WS attempt timed out',
      expect.objectContaining({ origin: 'foreground', timeoutMs: 3000 }),
    )
    expect(t.status).toBe('disconnected')
  })

  it('initial attempt 仍使用 connectTimeoutMs，不受 attemptTimeoutMs 影响', async () => {
    vi.useFakeTimers()
    const logger = makeLogger()
    const t = new WsTransport({
      url: URL,
      logger,
      reconnect: { enabled: false },
      connectTimeoutMs: 8000,
      attemptTimeoutMs: 3000,
    })
    const p = t.connect()
    const rejection = expect(p).rejects.toMatchObject({ code: 'Timeout' })

    await vi.advanceTimersByTimeAsync(3000)
    expect(t.status).toBe('connecting')

    await vi.advanceTimersByTimeAsync(5000)
    await rejection
    expect(logger.warn).toHaveBeenCalledWith(
      'WS attempt timed out',
      expect.objectContaining({ origin: 'initial', timeoutMs: 8000 }),
    )
    expect(t.status).toBe('disconnected')
  })

  it('握手阶段 onclose 失败后进入退避重连，而不是停在 disconnected', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: true, baseDelayMs: 100 },
    })

    const initial = t.connect()
    MockWebSocket.instances[0].closeEvent(1006, 'handshake failed')

    await expect(initial).rejects.toMatchObject({ code: 'NetworkError' })
    expect(t.status).toBe('reconnecting')

    await vi.advanceTimersByTimeAsync(100)
    expect(MockWebSocket.instances).toHaveLength(2)
  })
})

describe('WsTransport — async credential generation ownership', () => {
  it('deduplicates concurrent connect calls while credential lookup is pending', async () => {
    const credential = deferred<string | null>()
    const provider = vi.fn(() => credential.promise)
    const t = new RealWsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: false },
      credentialProvider: provider,
    })

    const first = t.connect()
    const second = t.connect()
    expect(provider).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(0)

    credential.resolve('async-token')
    await flushMicrotasks()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(MockWebSocket.instances[0].protocols).toEqual([
      'beecodeai.session',
      'beecodeai.token.async-token',
    ])
    MockWebSocket.instances[0].open()
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
  })

  it('disconnect during credential lookup prevents a late socket from being created', async () => {
    const credential = deferred<string | null>()
    const t = new RealWsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: false },
      credentialProvider: () => credential.promise,
    })
    const connection = t.connect()
    const rejection = expect(connection).rejects.toMatchObject({ code: 'NetworkError' })

    await t.disconnect()
    credential.resolve('late-token')
    await flushMicrotasks()

    await rejection
    expect(MockWebSocket.instances).toHaveLength(0)
    expect(t.status).toBe('disconnected')
  })

  it('reconnect supersedes the old lookup and only the replacement token can create a socket', async () => {
    const firstCredential = deferred<string | null>()
    const secondCredential = deferred<string | null>()
    const provider = vi
      .fn<() => Promise<string | null>>()
      .mockReturnValueOnce(firstCredential.promise)
      .mockReturnValueOnce(secondCredential.promise)
    const t = new RealWsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: false },
      credentialProvider: provider,
    })

    const original = t.connect()
    const replacement = t.reconnectNow('foreground')
    firstCredential.resolve('stale-token')
    await flushMicrotasks()
    expect(MockWebSocket.instances).toHaveLength(0)

    secondCredential.resolve('fresh-token')
    await flushMicrotasks()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(MockWebSocket.instances[0].protocols[1]).toBe('beecodeai.token.fresh-token')
    MockWebSocket.instances[0].open()
    await expect(Promise.all([original, replacement])).resolves.toEqual([undefined, undefined])
  })
})

describe('WsTransport — credential lookup 超时 (H3)', () => {
  it('credential lookup 永不 settle 时按 connectTimeoutMs 超时并调度重连，不永久停在 reconnecting', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const credential = deferred<string | null>()
    const provider = vi.fn(() => credential.promise)
    const logger = makeLogger()
    const t = new RealWsTransport({
      url: URL,
      logger,
      reconnect: { enabled: true, baseDelayMs: 100 },
      connectTimeoutMs: 8000,
      credentialProvider: provider,
    })

    const connection = t.connect()
    const rejection = expect(connection).rejects.toMatchObject({ code: 'Timeout' })
    expect(t.status).toBe('connecting')
    expect(provider).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(7999)
    expect(t.status).toBe('connecting')
    expect(logger.warn).not.toHaveBeenCalledWith('WS attempt creation failed', expect.anything())

    await vi.advanceTimersByTimeAsync(1)
    await rejection
    expect(t.status).toBe('reconnecting')
    expect(logger.warn).toHaveBeenCalledWith(
      'WS attempt creation failed',
      expect.objectContaining({ error: expect.stringContaining('Credential lookup timed out') }),
    )

    // 超时后必须调度了重连（而不是停在 reconnecting 且没有任何定时器）
    await vi.advanceTimersByTimeAsync(100)
    expect(provider).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(0)
  })

  it('credential lookup 在超时前 resolve 时清理计时器，不产生多余的失败或重连', async () => {
    vi.useFakeTimers()
    const credential = deferred<string | null>()
    const provider = vi.fn(() => credential.promise)
    const t = new RealWsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: true, baseDelayMs: 100 },
      connectTimeoutMs: 8000,
      credentialProvider: provider,
    })

    const connection = t.connect()
    credential.resolve('async-token')
    await flushMicrotasks()
    expect(MockWebSocket.instances).toHaveLength(1)
    MockWebSocket.instances[0].open()
    await connection
    expect(t.status).toBe('connected')
    expect(provider).toHaveBeenCalledOnce()
    // 只剩心跳 interval；lookup 超时计时器已被清理
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(8000)
    expect(provider).toHaveBeenCalledOnce()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(t.status).toBe('connected')
  })

  it('lookup 被 reconnectNow supersede 时清理旧计时器，只保留 replacement 的计时器', async () => {
    vi.useFakeTimers()
    const firstCredential = deferred<string | null>()
    const secondCredential = deferred<string | null>()
    const provider = vi
      .fn<() => Promise<string | null>>()
      .mockReturnValueOnce(firstCredential.promise)
      .mockReturnValueOnce(secondCredential.promise)
    const t = new RealWsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: false },
      connectTimeoutMs: 8000,
      credentialProvider: provider,
    })

    const original = t.connect()
    const replacement = t.reconnectNow('foreground')
    // 旧 lookup 的计时器已被清理，仅剩 replacement 的一个
    expect(vi.getTimerCount()).toBe(1)

    secondCredential.resolve('fresh-token')
    await flushMicrotasks()
    expect(MockWebSocket.instances).toHaveLength(1)
    MockWebSocket.instances[0].open()
    await Promise.all([original, replacement])
    expect(t.status).toBe('connected')

    await vi.advanceTimersByTimeAsync(8000)
    expect(provider).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('disconnect 期间清理 lookup 计时器，迟到的 resolve 不创建 socket', async () => {
    vi.useFakeTimers()
    const credential = deferred<string | null>()
    const provider = vi.fn(() => credential.promise)
    const t = new RealWsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: false },
      connectTimeoutMs: 8000,
      credentialProvider: provider,
    })

    const connection = t.connect()
    const rejection = expect(connection).rejects.toMatchObject({ code: 'NetworkError' })
    await t.disconnect()
    expect(vi.getTimerCount()).toBe(0)

    credential.resolve('late-token')
    await flushMicrotasks()
    await rejection
    expect(MockWebSocket.instances).toHaveLength(0)
    expect(t.status).toBe('disconnected')
  })
})

describe('WsTransport — subscribe RPC (v4.2)', () => {
  it('subscribe 发出 { type:"subscribe", requestId, sessionId } 帧并返回 Promise', async () => {
    const { t, ws } = await connected()

    const promise = t.subscribe(101)
    expect(promise).toBeInstanceOf(Promise)

    const frame = sentJson(ws)[0]
    expect(frame.type).toBe('subscribe')
    expect(frame.sessionId).toBe(101)
    expect(typeof frame.requestId).toBe('string')
    expect(frame.requestId as string).toMatch(/^c-/)
  })

  it('subscribe 带 lastSeq 时正确拼接进帧', async () => {
    const { t, ws } = await connected()
    void t.subscribe(101, 42)
    const frame = sentJson(ws)[0]
    expect(frame).toMatchObject({
      type: 'subscribe',
      sessionId: 101,
      lastSeq: 42,
    })
    expect(frame).toHaveProperty('requestId')
  })

  it('subscribe-response ok:true 时 Promise resolve 为 { status }', async () => {
    const { t, ws } = await connected()
    const promise = t.subscribe(101)
    const requestId = sentJson(ws)[0].requestId as string

    ws.message({
      type: 'subscribe-response',
      requestId,
      ok: true,
      result: { status: 'turn-running' },
    })

    const result: SubscribeResult = await promise
    expect(result).toEqual({ status: 'turn-running' })
  })

  it('subscribe-response ok:false 时 Promise reject 为 SdkError，code/message 正确', async () => {
    const { t, ws } = await connected()
    const promise = t.subscribe(102)
    const requestId = sentJson(ws)[0].requestId as string

    ws.message({
      type: 'subscribe-response',
      requestId,
      ok: false,
      error: { code: 'SessionNotFound', message: 'no such session' },
    })

    await expect(promise).rejects.toMatchObject({
      name: 'SdkError',
      code: 'SessionNotFound',
      status: 0,
    })
    await expect(promise).rejects.toThrow(/no such session/)
  })
})

describe('WsTransport — unsubscribe RPC (v4.2)', () => {
  it('unsubscribe 发出 { type:"unsubscribe", requestId, sessionId } 帧并返回 Promise', async () => {
    const { t, ws } = await connected()
    const promise = t.unsubscribe(101)
    expect(promise).toBeInstanceOf(Promise)

    const frame = sentJson(ws)[0]
    expect(frame.type).toBe('unsubscribe')
    expect(frame.sessionId).toBe(101)
    expect(typeof frame.requestId).toBe('string')
  })

  it('unsubscribe-response ok:true 无 result 时 resolve(undefined)', async () => {
    const { t, ws } = await connected()
    const promise = t.unsubscribe(101)
    const requestId = sentJson(ws)[0].requestId as string

    ws.message({ type: 'unsubscribe-response', requestId, ok: true })

    await expect(promise).resolves.toBeUndefined()
  })

  it('unsubscribe-response ok:false 时 Promise reject 为 SdkError', async () => {
    const { t, ws } = await connected()
    const promise = t.unsubscribe(101)
    const requestId = sentJson(ws)[0].requestId as string

    ws.message({
      type: 'unsubscribe-response',
      requestId,
      ok: false,
      error: { code: 'InvalidParams', message: 'bad sessionId' },
    })

    await expect(promise).rejects.toMatchObject({ name: 'SdkError', code: 'InvalidParams' })
  })
})

describe('WsTransport — pendingCalls 排队 / flush', () => {
  it('未连接时 wsCall 入 pendingCalls，连接建立后按顺序 flush', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })

    // 未 connect — subscribe 入队，不抛错
    const p1 = t.subscribe(201)
    const p2 = t.unsubscribe(202)
    expect(p1).toBeInstanceOf(Promise)
    expect(p2).toBeInstanceOf(Promise)

    const cp = t.connect()
    const ws = MockWebSocket.instances[0]
    expect(ws.sent).toHaveLength(0) // 连接 open 前不发
    ws.open()
    await cp

    const frames = sentJson(ws)
    expect(frames).toHaveLength(2)
    expect(frames[0]).toMatchObject({ type: 'subscribe', sessionId: 201 })
    expect(frames[1]).toMatchObject({ type: 'unsubscribe', sessionId: 202 })

    // flush 后 pendingCalls 清空：响应仍能路由
    ws.message({
      type: 'subscribe-response',
      requestId: frames[0].requestId,
      ok: true,
      result: { status: 'idle' },
    })
    await expect(p1).resolves.toEqual({ status: 'idle' })
  })

  it('flush 后 pendingCalls 不重发', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })
    void t.subscribe(201)

    const cp = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await cp
    expect(ws.sent).toHaveLength(1)

    // 已连接后新 call 直接发，不重发旧的
    void t.subscribe(202)
    expect(ws.sent).toHaveLength(2)
  })

  it('onopen 回调到达但 readyState 不是 OPEN 时不发布 connected', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]

    // 模拟 onopen 触发但 readyState 还是 CONNECTING 的场景
    // 这种情况下 isConnected() 应该返回 false
    ws.readyState = READY_CONNECTING
    ws.onopen?.(new Event('open'))
    expect(t.status).toBe('connecting')

    // subscribe 应该入 pendingCalls
    const _subscribePromise = t.subscribe(201)
    expect(ws.sent).toHaveLength(0)

    // 真正 OPEN 后才发布 connected 并 drain pending
    ws.open()
    await p
    expect(t.status).toBe('connected')
    expect(ws.sent).toHaveLength(1)
    expect(JSON.parse(ws.sent[0])).toMatchObject({ type: 'subscribe', sessionId: 201 })

    const _subscribePromise2 = t.subscribe(202)
    expect(ws.sent).toHaveLength(2)
    expect(JSON.parse(ws.sent[1])).toMatchObject({ type: 'subscribe', sessionId: 202 })
  })

  it('连接换代时保留 pending RPC，并在新 generation 连接后发送', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: true } })
    const initial = t.connect()
    const pending = t.subscribe(203)

    const recovery = t.reconnectNow('foreground')
    const recoveryWs = MockWebSocket.instances[1]
    expect(recoveryWs.sent).toHaveLength(0)

    recoveryWs.open()
    await Promise.all([initial, recovery])

    expect(sentJson(recoveryWs)).toEqual([
      expect.objectContaining({ type: 'subscribe', sessionId: 203 }),
    ])

    const frame = sentJson(recoveryWs)[0]
    recoveryWs.message({
      type: 'subscribe-response',
      requestId: frame.requestId,
      ok: true,
      result: { status: 'idle' },
    })
    await expect(pending).resolves.toEqual({ status: 'idle' })
  })
})

describe('WsTransport — 超时', () => {
  it('超时后 Promise reject 并从 inflight 删除（迟到的 response 被静默丢弃）', async () => {
    vi.useFakeTimers()
    const { t, ws, logger } = await connected({
      logger: makeLogger(),
      heartbeat: { intervalMs: 1_000_000 },
    })

    const promise = t.subscribe(201, undefined, { timeoutMs: 5000 })
    // 先挂载 rejection 断言，避免推进定时器时出现瞬时 unhandled rejection
    const rejection = expect(promise).rejects.toMatchObject({ name: 'SdkError', code: 'Timeout' })
    const requestId = sentJson(ws)[0].requestId as string

    await vi.advanceTimersByTimeAsync(5000)
    await rejection

    // 超时后迟到的 response：requestId 已不在 inflight → 静默丢弃
    ws.message({
      type: 'subscribe-response',
      requestId,
      ok: true,
      result: { status: 'idle' },
    })
    expect(logger.debug).toHaveBeenCalledWith(
      'Response with unknown requestId',
      expect.objectContaining({ requestId }),
    )
  })

  it('在超时前收到 response 时不 reject，正常 resolve', async () => {
    vi.useFakeTimers()
    const { t, ws } = await connected({ heartbeat: { intervalMs: 1_000_000 } })

    const promise = t.subscribe(201, undefined, { timeoutMs: 5000 })
    const requestId = sentJson(ws)[0].requestId as string

    await vi.advanceTimersByTimeAsync(4000)
    ws.message({
      type: 'subscribe-response',
      requestId,
      ok: true,
      result: { status: 'idle' },
    })
    await expect(promise).resolves.toEqual({ status: 'idle' })

    // 已 resolve，再推进超时点不应有副作用
    await vi.advanceTimersByTimeAsync(2000)
  })
})

describe('WsTransport — 断连拒绝 inflight / pending', () => {
  it('断连时所有 inflight 被 reject', async () => {
    const { t, ws } = await connected({ reconnect: { enabled: true, baseDelayMs: 1_000_000 } })

    const p1 = t.subscribe(201)
    const p2 = t.unsubscribe(202)

    ws.closeEvent(1006, 'lost')

    await expect(p1).rejects.toMatchObject({ name: 'SdkError' })
    await expect(p2).rejects.toMatchObject({ name: 'SdkError' })
  })

  it('disconnect() 时 pendingCalls 与 inflight 都被 reject', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })
    // 未连接 — 入 pendingCalls
    const pending = t.subscribe(203)

    const cp = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await cp
    // 已连接 — 入 inflight
    const inflight = t.subscribe(204)

    await t.disconnect()

    await expect(pending).rejects.toMatchObject({ name: 'SdkError' })
    await expect(inflight).rejects.toMatchObject({ name: 'SdkError' })
    void ws
  })
})

describe('WsTransport — response 路由', () => {
  it('收到未知 requestId 的 response 帧时静默丢弃，仅 logger.debug', async () => {
    const { t, ws, logger } = await connected()
    void t

    ws.message({ type: 'subscribe-response', requestId: 'c-nonexistent', ok: true, result: {} })
    expect(logger.debug).toHaveBeenCalledWith(
      'Response with unknown requestId',
      expect.objectContaining({ requestId: 'c-nonexistent' }),
    )
  })

  it('多个并发 inflight 按 requestId 严格路由不串台', async () => {
    const { t, ws } = await connected()

    const pA = t.subscribe(205)
    const pB = t.subscribe(206)
    const pC = t.unsubscribe(207)

    const frames = sentJson(ws)
    const idA = frames[0].requestId as string
    const idB = frames[1].requestId as string
    const idC = frames[2].requestId as string
    expect(new Set([idA, idB, idC]).size).toBe(3) // requestId 互不相同

    // 乱序回应
    ws.message({ type: 'unsubscribe-response', requestId: idC, ok: true })
    ws.message({
      type: 'subscribe-response',
      requestId: idB,
      ok: true,
      result: { status: 'idle' },
    })
    ws.message({
      type: 'subscribe-response',
      requestId: idA,
      ok: true,
      result: { status: 'turn-running' },
    })

    await expect(pA).resolves.toEqual({ status: 'turn-running' })
    await expect(pB).resolves.toEqual({ status: 'idle' })
    await expect(pC).resolves.toBeUndefined()
  })

  it('response 帧缺 requestId 时静默丢弃', async () => {
    const { t, ws, logger } = await connected()
    void t
    ws.message({ type: 'subscribe-response', ok: true, result: {} })
    expect(logger.debug).toHaveBeenCalledWith('Response missing requestId', expect.anything())
  })
})

describe('WsTransport — 消息分发', () => {
  it('收到 { type:"session-event", event } 触发 eventCallbacks', async () => {
    const { t, ws } = await connected()
    const events: StreamEvent[] = []
    t.onEvent((e) => events.push(e))

    const ev = {
      type: 'SDKMessage',
      sessionId: 201,
      seq: 1,
      data: { x: 1 },
    } as unknown as StreamEvent
    ws.message({ type: 'session-event', event: ev })

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual(ev)
  })

  it('invalid session-event frame is diagnosed and never dispatched', async () => {
    const { t, ws, logger } = await connected()
    const cb = vi.fn()
    t.onEvent(cb)
    ws.message({
      type: 'session-event',
      event: { type: 'SDKMessage', sessionId: 208, seq: -1, data: {} },
    })
    expect(cb).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      'Invalid session relay event',
      expect.objectContaining({ issues: expect.any(Array) }),
    )
    expect(logger.warn).toHaveBeenCalledWith(
      'Invalid session relay event',
      expect.not.objectContaining({ rawEvent: expect.anything() }),
    )
  })

  it('收到 { type:"pong" } 静默忽略，不触发任何回调', async () => {
    const { t, ws, logger } = await connected({ logger: makeLogger() })
    const events: StreamEvent[] = []
    t.onEvent((e) => events.push(e))

    ws.message({ type: 'pong' })
    expect(events).toHaveLength(0)
    expect(logger.debug).not.toHaveBeenCalledWith('Unknown WS message type', expect.anything())
  })

  it('非法 JSON 消息不抛错，仅 logger.warn', async () => {
    const { ws, logger } = await connected({ logger: makeLogger() })
    expect(() => ws.message('this is not json{')).not.toThrow()
    expect(logger.warn).toHaveBeenCalledWith(
      'Failed to parse WS message',
      expect.objectContaining({ rawLen: 17 }),
    )
    expect(logger.warn).toHaveBeenCalledWith(
      'Failed to parse WS message',
      expect.not.objectContaining({ raw: expect.anything() }),
    )
  })

  it('未知 type 不触发任何回调，仅 logger.debug', async () => {
    const { t, ws, logger } = await connected({ logger: makeLogger() })
    const events: StreamEvent[] = []
    t.onEvent((e) => events.push(e))

    ws.message({ type: 'mystery', foo: 1 })
    expect(events).toHaveLength(0)
    expect(logger.debug).toHaveBeenCalledWith('Unknown WS message type', { type: 'mystery' })
  })
})

describe('WsTransport — 重连', () => {
  it('reconnectNow() 作废挂起的旧握手并立即创建 recovery attempt', async () => {
    vi.useFakeTimers()
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: true, baseDelayMs: 100 },
      connectTimeoutMs: 8000,
    })

    const original = t.connect()
    const originalResult = original.catch((error: unknown) => error)
    const ws1 = MockWebSocket.instances[0]
    expect(t.status).toBe('connecting')

    const recovery = t.reconnectNow('foreground')
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(ws1.closeCalls).toHaveLength(1)
    expect(t.status).toBe('reconnecting')

    const ws2 = MockWebSocket.instances[1]
    ws2.open()

    await expect(recovery).resolves.toBeUndefined()
    await expect(originalResult).resolves.toBeUndefined()
    expect(t.status).toBe('connected')
  })

  it('supersession 跟随的新 attempt 真实失败时向原调用者暴露 NetworkError', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: true } })
    const initial = t.connect()
    const recovery = t.reconnectNow('foreground')

    MockWebSocket.instances[1].closeEvent(1006, 'recovery handshake failed')

    await expect(initial).rejects.toMatchObject({ code: 'NetworkError' })
    await expect(recovery).rejects.toMatchObject({ code: 'NetworkError' })
    expect(t.status).toBe('reconnecting')
  })

  it('recovery WebSocket 构造失败时不得残留假 connected，并继续退避重试', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { t } = await connected({ reconnect: { enabled: true, baseDelayMs: 100 } })
    MockWebSocket.constructError = new DOMException('constructor failed', 'SecurityError')

    const recovery = t.reconnectNow('foreground')

    await expect(recovery).rejects.toMatchObject({ code: 'NetworkError' })
    expect(t.status).toBe('reconnecting')

    await vi.advanceTimersByTimeAsync(100)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('online 替换仍在握手的 foreground recovery attempt', async () => {
    const { t } = await connected({ reconnect: { enabled: true } })
    const states: ConnectionStatus[] = []
    t.onStatus((status) => states.push(status))

    const foreground = t.reconnectNow('foreground')
    const online = t.reconnectNow('online')

    expect(MockWebSocket.instances).toHaveLength(3)
    expect(MockWebSocket.instances[1].closeCalls).toHaveLength(1)
    const recoveryWs = MockWebSocket.instances[2]
    recoveryWs.open()

    await expect(Promise.all([foreground, online])).resolves.toEqual([undefined, undefined])
    expect(t.status).toBe('connected')
    expect(states).toEqual(['reconnecting', 'connected'])
  })

  it.each(['foreground', 'online'] as const)(
    '重复的 %s recovery 复用同一个 attempt',
    async (reason) => {
      const { t } = await connected({ reconnect: { enabled: true } })

      const first = t.reconnectNow(reason)
      const second = t.reconnectNow(reason)

      expect(MockWebSocket.instances).toHaveLength(2)
      MockWebSocket.instances[1].open()
      await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
    },
  )

  it('foreground 不替换仍在握手的 online recovery attempt', async () => {
    const { t } = await connected({ reconnect: { enabled: true } })

    const online = t.reconnectNow('online')
    const foreground = t.reconnectNow('foreground')

    expect(MockWebSocket.instances).toHaveLength(2)
    MockWebSocket.instances[1].open()
    await expect(Promise.all([online, foreground])).resolves.toEqual([undefined, undefined])
  })

  it('旧 generation 迟到的 onopen 不能发布 connected 或影响新握手', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: true } })
    const original = t.connect()
    void original.catch(() => undefined)
    const ws1 = MockWebSocket.instances[0]
    const staleOpen = ws1.onopen

    const recovery = t.reconnectNow('foreground')
    const ws2 = MockWebSocket.instances[1]

    ws1.readyState = READY_OPEN
    staleOpen?.(new Event('open'))
    expect(t.status).toBe('reconnecting')
    expect(ws2.readyState).toBe(READY_CONNECTING)

    ws2.open()
    await recovery
    expect(t.status).toBe('connected')
  })

  it('断开后按指数退避调度重连，attempts 归零', async () => {
    vi.useFakeTimers()
    // Mock Math.random 稳定 jitter（factor=1.0），保证 delay 精确等于退避计算值
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: true, baseDelayMs: 100, maxDelayMs: 10_000 },
      heartbeat: { intervalMs: 1_000_000 },
    })

    const p = t.connect()
    const ws1 = MockWebSocket.instances[0]
    ws1.open()
    await p
    expect(t.status).toBe('connected')

    ws1.closeEvent(1006, 'lost')
    expect(t.status).toBe('reconnecting')

    // 第 1 次重连：base * 2^0 = 100ms
    await vi.advanceTimersByTimeAsync(100)
    expect(MockWebSocket.instances).toHaveLength(2)
    const ws2 = MockWebSocket.instances[1]
    ws2.open()
    await flushMicrotasks()
    expect(t.status).toBe('connected')

    // attempts 归零：再断一次仍是第一档延迟 100ms
    ws2.closeEvent(1006, 'lost again')
    await vi.advanceTimersByTimeAsync(99)
    expect(MockWebSocket.instances).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(2)
    expect(MockWebSocket.instances).toHaveLength(3)
  })

  it('退避期间手动 connect 成功后旧 reconnect timer 不得再创建 socket', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { t, ws: ws1 } = await connected({
      reconnect: { enabled: true, baseDelayMs: 100 },
      connectTimeoutMs: 8000,
    })

    ws1.closeEvent(1006, 'lost')
    expect(t.status).toBe('reconnecting')

    const manual = t.connect()
    const ws2 = MockWebSocket.instances[1]
    ws2.open()
    await manual

    await vi.advanceTimersByTimeAsync(100)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(t.status).toBe('connected')
  })

  it('reconnect.enabled=false 时关闭不重连', async () => {
    vi.useFakeTimers()
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await p

    ws.closeEvent(1006, 'lost')
    expect(t.status).toBe('disconnected')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('disconnect() 后不再重连', async () => {
    vi.useFakeTimers()
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: true, baseDelayMs: 50 },
    })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await p

    await t.disconnect()
    await vi.advanceTimersByTimeAsync(5000)
    expect(MockWebSocket.instances).toHaveLength(1)
  })
})

describe('WsTransport — 心跳', () => {
  it('连接后按 intervalMs 定时发 { type:"ping" }', async () => {
    vi.useFakeTimers()
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: false },
      heartbeat: { intervalMs: 1000 },
    })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await p

    expect(ws.sent).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(sentJson(ws)).toEqual([{ type: 'ping' }])
    await vi.advanceTimersByTimeAsync(2000)
    expect(sentJson(ws)).toEqual([{ type: 'ping' }, { type: 'ping' }, { type: 'ping' }])
  })

  it('disconnect 后停止心跳', async () => {
    vi.useFakeTimers()
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: false },
      heartbeat: { intervalMs: 1000 },
    })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await p

    await t.disconnect()
    await vi.advanceTimersByTimeAsync(5000)
    expect(ws.sent).toHaveLength(0)
  })
})

describe('WsTransport — pong 超时检测', () => {
  it('发送 ping 后启动 pong 超时计时器，pong 超时时关闭连接', async () => {
    vi.useFakeTimers()
    const logger = makeLogger()
    const t = new WsTransport({
      url: URL,
      logger,
      reconnect: { enabled: true, baseDelayMs: 100, maxDelayMs: 10_000 },
      // 使用大间隔避免心跳干扰测试
      heartbeat: { intervalMs: 100_000, pongTimeoutMs: 5000 },
    })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await p
    expect(t.status).toBe('connected')

    // 发送 ping（第 1 次心跳）
    await vi.advanceTimersByTimeAsync(100_000)
    expect(sentJson(ws)).toEqual([{ type: 'ping' }])

    // 推进 4999ms，还在 pong 超时内
    await vi.advanceTimersByTimeAsync(4999)
    expect(t.status).toBe('connected')

    // 推进 1ms，pong 超时（5000ms），关闭连接并触发重连
    await vi.advanceTimersByTimeAsync(1)
    expect(t.status).toBe('reconnecting')
    expect(ws.closeCalls[0]).toMatchObject({ code: 4002, reason: 'Pong timeout' })
    expect(logger.warn).toHaveBeenCalledWith(
      'Pong timeout, closing connection',
      expect.objectContaining({ pongTimeoutMs: 5000 }),
    )
  })

  it('收到 pong 时清除超时计时器', async () => {
    vi.useFakeTimers()
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: true, baseDelayMs: 100, maxDelayMs: 10_000 },
      heartbeat: { intervalMs: 1000, pongTimeoutMs: 5000 },
    })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await p

    // 发送 ping
    await vi.advanceTimersByTimeAsync(1000)

    // 收到 pong
    ws.message({ type: 'pong' })

    // 推进时间超过 pong 超时，不应关闭连接
    await vi.advanceTimersByTimeAsync(6000)
    expect(t.status).toBe('connected')
  })

  it('旧 generation 的 pong timeout 到期时不得关闭 recovery socket', async () => {
    vi.useFakeTimers()
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: true, baseDelayMs: 100 },
      heartbeat: { intervalMs: 10_000, pongTimeoutMs: 5000 },
    })
    const initial = t.connect()
    const oldWs = MockWebSocket.instances[0]
    oldWs.open()
    await initial

    await vi.advanceTimersByTimeAsync(10_000)
    expect(sentJson(oldWs)).toEqual([{ type: 'ping' }])

    const recovery = t.reconnectNow('foreground')
    const recoveryWs = MockWebSocket.instances[1]
    recoveryWs.open()
    await recovery

    await vi.advanceTimersByTimeAsync(5000)
    expect(t.status).toBe('connected')
    expect(recoveryWs.readyState).toBe(READY_OPEN)
    expect(recoveryWs.closeCalls).toHaveLength(0)
  })

  it('pongTimeoutMs=0 时不启用 pong 超时检测', async () => {
    vi.useFakeTimers()
    const t = new WsTransport({
      url: URL,
      logger: makeLogger(),
      reconnect: { enabled: true, baseDelayMs: 100, maxDelayMs: 10_000 },
      heartbeat: { intervalMs: 1000, pongTimeoutMs: 0 },
    })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await p

    // 发送 ping
    await vi.advanceTimersByTimeAsync(1000)

    // 推进很长时间，不应关闭连接
    await vi.advanceTimersByTimeAsync(60_000)
    expect(t.status).toBe('connected')
  })
})
