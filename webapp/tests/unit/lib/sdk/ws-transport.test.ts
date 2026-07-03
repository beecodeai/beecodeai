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
import { WsTransport } from '@/lib/sdk/ws-transport.js'

// ─── MockWebSocket ────────────────────────────────────────────────────

const READY_CONNECTING = 0
const READY_OPEN = 1
const READY_CLOSING = 2
const READY_CLOSED = 3

class MockWebSocket {
  static instances: MockWebSocket[] = []
  static CONNECTING = READY_CONNECTING
  static OPEN = READY_OPEN
  static CLOSING = READY_CLOSING
  static CLOSED = READY_CLOSED

  url: string
  readyState = READY_CONNECTING
  sent: string[] = []
  onopen: ((ev?: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev?: Event) => void) | null = null
  onclose: ((ev: CloseEvent) => void) | null = null
  closeCalls: { code?: number; reason?: string }[] = []

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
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

// ─── Setup / Teardown ─────────────────────────────────────────────────

beforeEach(() => {
  MockWebSocket.instances = []
  vi.stubGlobal('WebSocket', MockWebSocket)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const URL = 'ws://localhost:9999/ws'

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
    ws.open()
    await p

    expect(t.status).toBe('connected')
    expect(states).toContain('connecting')
    expect(states).toContain('connected')
  })

  it('disconnect() 后 status 变为 disconnected 并调用 ws.close', async () => {
    const { t, ws } = await connected()
    await t.disconnect()
    expect(t.status).toBe('disconnected')
    expect(ws.closeCalls).toHaveLength(1)
    expect(ws.closeCalls[0].code).toBe(1000)
  })

  it('连接失败（onclose 在 connect 之前）promise reject 为 NetworkError', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.closeEvent(1006, 'failed')
    await expect(p).rejects.toMatchObject({ code: 'NetworkError', status: 0 })
    expect(t.status).toBe('disconnected')
  })

  it('已连接时再调用 connect() 直接 resolve，不创建新 WebSocket', async () => {
    const { t } = await connected()
    await t.connect()
    expect(MockWebSocket.instances).toHaveLength(1)
  })
})

describe('WsTransport — subscribe RPC (v4.2)', () => {
  it('subscribe 发出 { type:"subscribe", requestId, sessionId } 帧并返回 Promise', async () => {
    const { t, ws } = await connected()

    const promise = t.subscribe('sess-1')
    expect(promise).toBeInstanceOf(Promise)

    const frame = sentJson(ws)[0]
    expect(frame.type).toBe('subscribe')
    expect(frame.sessionId).toBe('sess-1')
    expect(typeof frame.requestId).toBe('string')
    expect(frame.requestId as string).toMatch(/^c-/)
  })

  it('subscribe 带 lastSeq / lastUUID 时正确拼接进帧', async () => {
    const { t, ws } = await connected()
    void t.subscribe('sess-1', 42, 'uuid-x')
    const frame = sentJson(ws)[0]
    expect(frame).toMatchObject({
      type: 'subscribe',
      sessionId: 'sess-1',
      lastSeq: 42,
      lastUUID: 'uuid-x',
    })
    expect(frame).toHaveProperty('requestId')
  })

  it('subscribe-response ok:true 时 Promise resolve 为 { firstAvailableSeq, status }', async () => {
    const { t, ws } = await connected()
    const promise = t.subscribe('sess-1')
    const requestId = sentJson(ws)[0].requestId as string

    ws.message({
      type: 'subscribe-response',
      requestId,
      ok: true,
      result: { firstAvailableSeq: 7, status: 'turn-running' },
    })

    const result: SubscribeResult = await promise
    expect(result).toEqual({ firstAvailableSeq: 7, status: 'turn-running' })
  })

  it('subscribe-response ok:false 时 Promise reject 为 SdkError，code/message 正确', async () => {
    const { t, ws } = await connected()
    const promise = t.subscribe('sess-x')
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
    const promise = t.unsubscribe('sess-1')
    expect(promise).toBeInstanceOf(Promise)

    const frame = sentJson(ws)[0]
    expect(frame.type).toBe('unsubscribe')
    expect(frame.sessionId).toBe('sess-1')
    expect(typeof frame.requestId).toBe('string')
  })

  it('unsubscribe-response ok:true 无 result 时 resolve(undefined)', async () => {
    const { t, ws } = await connected()
    const promise = t.unsubscribe('sess-1')
    const requestId = sentJson(ws)[0].requestId as string

    ws.message({ type: 'unsubscribe-response', requestId, ok: true })

    await expect(promise).resolves.toBeUndefined()
  })

  it('unsubscribe-response ok:false 时 Promise reject 为 SdkError', async () => {
    const { t, ws } = await connected()
    const promise = t.unsubscribe('sess-1')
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
    const p1 = t.subscribe('s1', 1)
    const p2 = t.unsubscribe('s2')
    expect(p1).toBeInstanceOf(Promise)
    expect(p2).toBeInstanceOf(Promise)

    const cp = t.connect()
    const ws = MockWebSocket.instances[0]
    expect(ws.sent).toHaveLength(0) // 连接 open 前不发
    ws.open()
    await cp

    const frames = sentJson(ws)
    expect(frames).toHaveLength(2)
    expect(frames[0]).toMatchObject({ type: 'subscribe', sessionId: 's1', lastSeq: 1 })
    expect(frames[1]).toMatchObject({ type: 'unsubscribe', sessionId: 's2' })

    // flush 后 pendingCalls 清空：响应仍能路由
    ws.message({
      type: 'subscribe-response',
      requestId: frames[0].requestId,
      ok: true,
      result: { firstAvailableSeq: 0, status: 'idle' },
    })
    await expect(p1).resolves.toEqual({ firstAvailableSeq: 0, status: 'idle' })
  })

  it('flush 后 pendingCalls 不重发', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })
    void t.subscribe('s1')

    const cp = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await cp
    expect(ws.sent).toHaveLength(1)

    // 已连接后新 call 直接发，不重发旧的
    void t.subscribe('s2')
    expect(ws.sent).toHaveLength(2)
  })

  it('readyState 为 CONNECTING 时 wsCall 入 pendingCalls（重连竞态场景）', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })
    const p = t.connect()
    const ws = MockWebSocket.instances[0]

    // 模拟 onopen 触发但 readyState 还是 CONNECTING 的场景
    // 这种情况下 isConnected() 应该返回 false
    ws.readyState = READY_CONNECTING
    ws.onopen?.(new Event('open'))
    await p

    // 验证 status 已变为 connected
    expect(t.status).toBe('connected')

    // 由于 readyState 不是 OPEN，subscribe 应该入 pendingCalls
    const _subscribePromise = t.subscribe('s1')
    expect(ws.sent).toHaveLength(0) // 没有发送任何消息

    // 设置 readyState 为 OPEN，验证新的 wsCall 会直接发送
    ws.readyState = READY_OPEN
    const _subscribePromise2 = t.subscribe('s2')
    expect(ws.sent).toHaveLength(1) // 只有 s2 被发送
    expect(JSON.parse(ws.sent[0])).toMatchObject({ type: 'subscribe', sessionId: 's2' })
  })
})

describe('WsTransport — 超时', () => {
  it('超时后 Promise reject 并从 inflight 删除（迟到的 response 被静默丢弃）', async () => {
    vi.useFakeTimers()
    const { t, ws, logger } = await connected({
      logger: makeLogger(),
      heartbeat: { intervalMs: 1_000_000 },
    })

    const promise = t.subscribe('s1', undefined, undefined, { timeoutMs: 5000 })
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
      result: { firstAvailableSeq: 0, status: 'idle' },
    })
    expect(logger.debug).toHaveBeenCalledWith(
      'Response with unknown requestId',
      expect.objectContaining({ requestId }),
    )
  })

  it('在超时前收到 response 时不 reject，正常 resolve', async () => {
    vi.useFakeTimers()
    const { t, ws } = await connected({ heartbeat: { intervalMs: 1_000_000 } })

    const promise = t.subscribe('s1', undefined, undefined, { timeoutMs: 5000 })
    const requestId = sentJson(ws)[0].requestId as string

    await vi.advanceTimersByTimeAsync(4000)
    ws.message({
      type: 'subscribe-response',
      requestId,
      ok: true,
      result: { firstAvailableSeq: 1, status: 'idle' },
    })
    await expect(promise).resolves.toEqual({ firstAvailableSeq: 1, status: 'idle' })

    // 已 resolve，再推进超时点不应有副作用
    await vi.advanceTimersByTimeAsync(2000)
  })
})

describe('WsTransport — 断连拒绝 inflight / pending', () => {
  it('断连时所有 inflight 被 reject', async () => {
    const { t, ws } = await connected({ reconnect: { enabled: true, baseDelayMs: 1_000_000 } })

    const p1 = t.subscribe('s1')
    const p2 = t.unsubscribe('s2')

    ws.closeEvent(1006, 'lost')

    await expect(p1).rejects.toMatchObject({ name: 'SdkError' })
    await expect(p2).rejects.toMatchObject({ name: 'SdkError' })
  })

  it('disconnect() 时 pendingCalls 与 inflight 都被 reject', async () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })
    // 未连接 — 入 pendingCalls
    const pending = t.subscribe('s-pending')

    const cp = t.connect()
    const ws = MockWebSocket.instances[0]
    ws.open()
    await cp
    // 已连接 — 入 inflight
    const inflight = t.subscribe('s-inflight')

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

    const pA = t.subscribe('sA')
    const pB = t.subscribe('sB')
    const pC = t.unsubscribe('sC')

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
      result: { firstAvailableSeq: 20, status: 'idle' },
    })
    ws.message({
      type: 'subscribe-response',
      requestId: idA,
      ok: true,
      result: { firstAvailableSeq: 10, status: 'turn-running' },
    })

    await expect(pA).resolves.toEqual({ firstAvailableSeq: 10, status: 'turn-running' })
    await expect(pB).resolves.toEqual({ firstAvailableSeq: 20, status: 'idle' })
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
      sessionId: 's1',
      seq: 0,
      data: { x: 1 },
    } as unknown as StreamEvent
    ws.message({ type: 'session-event', event: ev })

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual(ev)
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
      expect.objectContaining({ raw: expect.any(String) }),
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

describe('WsTransport — resetReconnect', () => {
  it('清除重连定时器并重置 attempts，下次断开仍从 baseDelay 开始', async () => {
    vi.useFakeTimers()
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

    // 断开 → 进入 reconnecting
    ws1.closeEvent(1006, 'lost')
    expect(t.status).toBe('reconnecting')

    // 第 1 次重连成功
    await vi.advanceTimersByTimeAsync(100)
    const ws2 = MockWebSocket.instances[1]
    ws2.open()
    await flushMicrotasks()

    // 再断开 → 进入 reconnecting（此时 attempts=0 → delay=100）
    ws2.closeEvent(1006, 'lost again')
    expect(t.status).toBe('reconnecting')

    // 推进一小段时间但不到 100ms，确认定时器还在
    await vi.advanceTimersByTimeAsync(50)
    expect(MockWebSocket.instances).toHaveLength(2)

    // 调用 resetReconnect：清除定时器 + 归零 attempts
    t.resetReconnect()

    // 手动调 connect() 模拟前台恢复
    const p2 = t.connect()
    const ws3 = MockWebSocket.instances[2]
    ws3.open()
    await p2
    expect(t.status).toBe('connected')
    expect(MockWebSocket.instances).toHaveLength(3)

    // 验证 attempts 归零：再断开，delay 仍是 baseDelay(100ms) 而非累积值
    ws3.closeEvent(1006, 'lost third')
    await vi.advanceTimersByTimeAsync(100)
    expect(MockWebSocket.instances).toHaveLength(4)
  })

  it('已连接时调用 resetReconnect 无副作用', async () => {
    const { t } = await connected({ reconnect: { enabled: true, baseDelayMs: 100 } })
    expect(t.status).toBe('connected')
    t.resetReconnect()
    expect(t.status).toBe('connected')
  })

  it('断开状态（reconnect=false）调用 resetReconnect 无副作用', () => {
    const t = new WsTransport({ url: URL, logger: makeLogger(), reconnect: { enabled: false } })
    expect(t.status).toBe('disconnected')
    t.resetReconnect()
    expect(t.status).toBe('disconnected')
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
