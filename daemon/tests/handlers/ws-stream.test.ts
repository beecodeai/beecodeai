/**
 * 单元测试 — handlers/ws-stream (v4.2)
 *
 * v4.2 RPC 化 WS 控制帧：
 *  - subscribe {type, requestId, sessionId, lastSeq?, lastUUID?}
 *    → subscribe-response {type, requestId, ok:true, result:{firstAvailableSeq, status}}
 *      或 {type, requestId, ok:false, error:{code, message}}
 *  - unsubscribe {type, requestId, sessionId}
 *    → unsubscribe-response {type, requestId, ok:true}
 *  - ping → pong
 *
 * 行为：
 *  1. subscribe 已知 sessionId → subscribe-response.ok + 重放 buffer + 注册 listener
 *  2. subscribe 未知 sessionId → subscribe-response.error.code = 'SessionNotFound'
 *  3. subscribe 时 lastSeq < firstAvailableSeq → **仍 subscribe 成功**，
 *     result.firstAvailableSeq 暴露截断起点；客户端自行判断 gap
 *  4. subscribe 已 completed 的 buffer → 重放后不挂 listener
 *  5. unsubscribe → 移除 listener + unsubscribe-response
 *  6. ping → pong
 *  7. WS close → 清空所有订阅 listener
 *  8. 非法/未知帧 / 缺 requestId → 静默忽略
 */

import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'
import { broadcastToAll, handleStreamWebSocket } from '../../src/handlers/ws-stream'
import { SessionRegistry } from '../../src/session/registry'
import type { QueryFactory } from '../../src/session/sdk-adapter'

// ─── Fake WebSocket ─────────────────────────────────────────────────

const WS_OPEN = 1

class FakeWebSocket extends EventEmitter {
  readyState = WS_OPEN
  send = vi.fn((_data: string) => {
    /* noop */
  })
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

// ─── Fake SDK Query —— prompt 关闭后让 generator 自然结束 ────────────

function makeFakeQuery(): Query {
  let done = false
  let resolveWait: (() => void) | null = null

  const generator = (async function* (): AsyncGenerator<SDKMessage, void> {
    while (!done) {
      await new Promise<void>((r) => {
        /* wait until finishGenerator() */
        resolveWait = r
      })
    }
  })()

  return Object.assign(generator, {
    interrupt: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
    setPermissionMode: vi.fn().mockResolvedValue(undefined),
    setMaxThinkingTokens: vi.fn().mockResolvedValue(undefined),
    initializationResult: vi.fn().mockResolvedValue({}),
    supportedCommands: vi.fn().mockResolvedValue([]),
    supportedModels: vi.fn().mockResolvedValue([]),
    supportedAgents: vi.fn().mockResolvedValue([]),
    mcpServerStatus: vi.fn().mockResolvedValue({}),
    getContextUsage: vi.fn().mockResolvedValue({}),
    reloadPlugins: vi.fn().mockResolvedValue({}),
    accountInfo: vi.fn().mockResolvedValue({}),
    seedReadState: vi.fn().mockResolvedValue(undefined),
    reconnectMcpServer: vi.fn().mockResolvedValue(undefined),
    toggleMcpServer: vi.fn().mockResolvedValue(undefined),
    setMcpServers: vi.fn().mockResolvedValue({}),
    readFile: vi.fn().mockResolvedValue({}),
    rewindFiles: vi.fn().mockResolvedValue({}),
    applyFlagSettings: vi.fn().mockResolvedValue(undefined),
    stopTask: vi.fn().mockResolvedValue(undefined),
    streamInput: vi.fn().mockResolvedValue(undefined),
    backgroundTasks: vi.fn().mockResolvedValue(false),
    close: vi.fn(() => {
      done = true
      resolveWait?.()
      resolveWait = null
    }),
    [Symbol.asyncDispose]: vi.fn().mockResolvedValue(undefined),
  }) as unknown as Query
}

function makeFactory(query: Query): QueryFactory {
  return (args: { prompt: AsyncIterable<SDKUserMessage>; options: unknown }) => {
    void (async () => {
      try {
        for await (const _ of args.prompt) {
          /* drain */
        }
      } catch {
        /* ignore */
      }
    })()
    return query
  }
}

function setupRegistry(sessionId = 's1', bufferOpts?: { keepRecentTurns?: number }) {
  const registry = new SessionRegistry({ buffer: bufferOpts })
  registry.openSession({
    sessionId,
    options: {},
    queryFactory: makeFactory(makeFakeQuery()),
  })
  return registry
}

beforeEach(() => {
  vi.clearAllMocks()
})

// ─── subscribe RPC 主路径 ──────────────────────────────────────────

describe('handleStreamWebSocket — subscribe', () => {
  it('replies subscribe-response.ok with firstAvailableSeq=0 and status=idle', () => {
    const registry = setupRegistry('s1')
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1' })

    expect(ws.sent.length).toBe(1)
    expect(ws.sent[0]).toEqual({
      type: 'subscribe-response',
      requestId: 'r1',
      ok: true,
      result: { effectiveLastSeq: -1, firstAvailableSeq: 0, status: 'idle' },
    })
  })

  it('replies status=turn-running when entry status is turn-running', () => {
    const registry = setupRegistry('s1')
    // 模拟 consumeEvents onTurnStart 触发后的状态（生产中真的会发生）
    const entry = registry.get('s1')!
    entry.status = 'turn-running'
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1' })
    const resp = ws.sent[0] as { ok: true; result: { status: string } }
    expect(resp.result.status).toBe('turn-running')
  })

  it('replays buffer events after lastSeq=-1 (all)', () => {
    const registry = setupRegistry('s1')
    const buffer = registry.get('s1')!.buffer
    buffer.append({ kind: 'sdk', data: { type: 'system', subtype: 'init' } as SDKMessage })
    buffer.append({
      kind: 'sdk',
      data: { type: 'assistant', message: { content: [] } } as unknown as SDKMessage,
    })

    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1', lastSeq: -1 })

    // 0: subscribe-response, 1: event(seq=0), 2: event(seq=1)
    expect(ws.sent.length).toBe(3)
    expect((ws.sent[0] as { type: string }).type).toBe('subscribe-response')
    expect((ws.sent[1] as { event: { seq: number } }).event.seq).toBe(0)
    expect((ws.sent[2] as { event: { seq: number } }).event.seq).toBe(1)
  })

  it('replays only events strictly after lastSeq', () => {
    const registry = setupRegistry('s1')
    const buffer = registry.get('s1')!.buffer
    buffer.append({ kind: 'sdk', data: { type: 'system', subtype: 'init' } as SDKMessage })
    buffer.append({ kind: 'sdk', data: { type: 'assistant' } as unknown as SDKMessage })

    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1', lastSeq: 0 })

    expect(ws.sent.length).toBe(2)
    expect((ws.sent[1] as { event: { seq: number } }).event.seq).toBe(1)
  })

  it('pushes new events via listener after subscribe', () => {
    const registry = setupRegistry('s1')
    const buffer = registry.get('s1')!.buffer

    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1' })
    expect(ws.sent.length).toBe(1)

    buffer.append({ kind: 'sdk', data: { type: 'assistant' } as unknown as SDKMessage })
    expect(ws.sent.length).toBe(2)
    expect((ws.sent[1] as { type: string }).type).toBe('session-event')
    expect((ws.sent[1] as { event: { seq: number } }).event.seq).toBe(0)
  })

  it('does not double-deliver events that arrive between snapshot and listener add', () => {
    const registry = setupRegistry('s1')
    const buffer = registry.get('s1')!.buffer
    buffer.append({ kind: 'sdk', data: { type: 'system', subtype: 'init' } as SDKMessage })

    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1', lastSeq: -1 })

    expect(ws.sent.length).toBe(2)

    buffer.append({ kind: 'sdk', data: { type: 'assistant' } as unknown as SDKMessage })
    expect(ws.sent.length).toBe(3)
    expect((ws.sent[2] as { event: { seq: number } }).event.seq).toBe(1)
  })

  it('returns subscribe-response.error.SessionNotFound for unknown sessionId', () => {
    const registry = setupRegistry('s1')
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r2', sessionId: 'ghost' })

    expect(ws.sent.length).toBe(1)
    expect(ws.sent[0]).toEqual({
      type: 'subscribe-response',
      requestId: 'r2',
      ok: false,
      error: {
        code: 'SessionNotFound',
        message: expect.stringContaining('ghost') as unknown as string,
      },
    })
  })

  it('subscribe SUCCEEDS even when lastSeq < firstAvailableSeq; firstAvailableSeq exposes gap', () => {
    const registry = setupRegistry('s1', { keepRecentTurns: 1 })
    const buffer = registry.get('s1')!.buffer
    // 2 个 turn 边界 → firstAvailableSeq 上抬
    buffer.append({ kind: 'sdk', data: { type: 'assistant' } as unknown as SDKMessage })
    buffer.append({ kind: 'sdk', data: { type: 'result' } as unknown as SDKMessage })
    buffer.append({ kind: 'sdk', data: { type: 'assistant' } as unknown as SDKMessage })
    buffer.append({ kind: 'sdk', data: { type: 'result' } as unknown as SDKMessage })
    expect(buffer.firstAvailableSeq).toBeGreaterThan(0)

    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r3', sessionId: 's1', lastSeq: -1 })

    const resp = ws.sent[0] as { ok: true; result: { firstAvailableSeq: number; status: string } }
    expect(resp.ok).toBe(true)
    expect(resp.result.firstAvailableSeq).toBe(buffer.firstAvailableSeq)
    // 后续帧是 buffer 现存事件的重放
    expect(ws.sent.length).toBeGreaterThan(1)
  })

  it('resolves lastUUID before lastSeq', () => {
    const registry = setupRegistry('s1')
    const buffer = registry.get('s1')!.buffer
    buffer.append({
      kind: 'sdk',
      data: { type: 'assistant', uuid: 'u-0' } as unknown as SDKMessage,
    })
    buffer.append({
      kind: 'sdk',
      data: { type: 'assistant', uuid: 'u-1' } as unknown as SDKMessage,
    })
    buffer.append({
      kind: 'sdk',
      data: { type: 'assistant', uuid: 'u-2' } as unknown as SDKMessage,
    })

    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r4', sessionId: 's1', lastSeq: -1, lastUUID: 'u-1' })

    expect(ws.sent.length).toBe(2)
    expect((ws.sent[1] as { event: { seq: number } }).event.seq).toBe(2)
  })

  it('does not register listener when buffer is completed (no live push)', () => {
    const registry = setupRegistry('s1')
    const buffer = registry.get('s1')!.buffer
    buffer.append({ kind: 'sdk', data: { type: 'assistant' } as unknown as SDKMessage })
    buffer.markCompleted()

    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r5', sessionId: 's1' })
    expect(ws.sent.length).toBe(2)

    buffer.append({ kind: 'sdk', data: { type: 'result' } as unknown as SDKMessage })
    expect(ws.sent.length).toBe(2)
  })
})

// ─── unsubscribe / close ─────────────────────────────────────────

describe('handleStreamWebSocket — unsubscribe / close', () => {
  it('removes listener on unsubscribe and replies unsubscribe-response', () => {
    const registry = setupRegistry('s1')
    const buffer = registry.get('s1')!.buffer

    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1' })
    buffer.append({ kind: 'sdk', data: { type: 'assistant' } as unknown as SDKMessage })
    expect(ws.sent.length).toBe(2)

    ws.recv({ type: 'unsubscribe', requestId: 'r2', sessionId: 's1' })
    expect(ws.sent.length).toBe(3)
    expect(ws.sent[2]).toEqual({
      type: 'unsubscribe-response',
      requestId: 'r2',
      ok: true,
    })

    buffer.append({ kind: 'sdk', data: { type: 'result' } as unknown as SDKMessage })
    expect(ws.sent.length).toBe(3) // 不再推送
  })

  it('removes listener on ws close', () => {
    const registry = setupRegistry('s1')
    const buffer = registry.get('s1')!.buffer

    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', requestId: 'r1', sessionId: 's1' })
    const before = ws.sent.length

    ws.closeConn()
    buffer.append({ kind: 'sdk', data: { type: 'result' } as unknown as SDKMessage })
    expect(ws.sent.length).toBe(before)
  })
})

// ─── ping / pong + 错误帧 ─────────────────────────────────────────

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

  it('silently ignores subscribe without requestId (now required)', () => {
    const registry = setupRegistry('s1')
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe', sessionId: 's1' })
    expect(ws.sent).toEqual([])
  })
})

// ─── 全局通知广播（v4.3） ──────────────────────────────────────────

describe('handleStreamWebSocket — global-event broadcast', () => {
  it('sends global-event frame to all connected WS clients', () => {
    const registry = setupRegistry('s1')
    const ws1 = new FakeWebSocket()
    const ws2 = new FakeWebSocket()
    handleStreamWebSocket(ws1 as unknown as WebSocket, makeReq(), registry)
    handleStreamWebSocket(ws2 as unknown as WebSocket, makeReq(), registry)

    broadcastToAll({ type: 'task.created', task: { id: 'repo1_1' } as any })

    expect(ws1.sent.length).toBe(1)
    expect(ws1.sent[0]).toEqual({
      type: 'global-event',
      event: { type: 'task.created', task: { id: 'repo1_1' } },
    })
    expect(ws2.sent.length).toBe(1)
    expect(ws2.sent[0]).toEqual(ws1.sent[0])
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
    expect(ws2.sent[0]).toEqual({
      type: 'global-event',
      event: { type: 'session.updated', session: { id: 's2' } },
    })
  })

  it('broadcasts session.created global-event', () => {
    const registry = setupRegistry('s1')
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)

    broadcastToAll({
      type: 'session.created',
      session: {
        id: 's2',
        task_id: 'repo1_1',
        agent_id: 'a1',
        workdir: '/tmp',
        status: 'active',
        created_at: 0,
        ended_at: null,
      },
    })

    expect(ws.sent.length).toBe(1)
    expect(ws.sent[0].type).toBe('global-event')
    expect((ws.sent[0] as { event: { type: string } }).event.type).toBe('session.created')
  })
})
