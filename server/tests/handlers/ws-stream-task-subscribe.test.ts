/**
 * 单元测试 — handlers/ws-stream per-task 订阅（v4.3 新增）
 *
 * 验证 subscribe-task / unsubscribe-task 帧：
 *  1. subscribe-task 已知 taskId → subscribe-task-response.ok + 重放历史 events + 注册 listener
 *  2. subscribe-task 未知 taskId → error.code = 'TaskNotFound'
 *  3. subscribe-task lastEventId 过滤正确
 *  4. unsubscribe-task 移除 listener
 *  5. task-event 帧 per-task 推送（订阅者收到，未订阅者收不到）
 *  6. WS close 清理 task 订阅
 */
import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'
import type { TaskRow } from '../../src/db/tasks'
import type { TaskEvent } from '../../src/schemas/task-events'

// ─── Mocks ──────────────────────────────────────────────────────────

vi.mock('../../src/db/database', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('../../src/db/tasks', () => ({
  getTask: vi.fn(),
}))

vi.mock('../../src/handlers/task-event', () => ({
  getFirstTaskEventId: vi.fn(),
  listTaskEvents: vi.fn(),
  listTaskEventsForWire: vi.fn(),
  handleTaskEvent: vi.fn(),
  shouldDeliverToAgent: vi.fn(),
}))

import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { getTask } from '../../src/db/tasks'
import {
  getFirstTaskEventId,
  listTaskEvents,
  listTaskEventsForWire,
} from '../../src/handlers/task-event'
import { broadcastToTaskSubscribers, handleStreamWebSocket } from '../../src/handlers/ws-stream'
import { SessionRegistry } from '../../src/session/registry'
import type { QueryFactory } from '../../src/session/sdk-adapter'

// ─── Fake WebSocket ─────────────────────────────────────────────────

const WS_OPEN = 1

class FakeWebSocket extends EventEmitter {
  readyState = WS_OPEN
  sent: unknown[] = []
  send = vi.fn((data: string) => {
    this.sent.push(JSON.parse(data))
  })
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

// ─── Fake SDK Query（保持 SessionRegistry 构造需要） ───────────────

function makeFakeQuery(): Query {
  let done = false
  let resolveWait: (() => void) | null = null

  const generator = (async function* (): AsyncGenerator<SDKMessage, void> {
    while (!done) {
      await new Promise<void>((r) => {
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
    reloadPlugins: vi.fn().mockResolvedValue(undefined),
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

function setupRegistry(): SessionRegistry {
  const registry = new SessionRegistry({})
  registry.openSession({
    sessionId: 's-dummy',
    options: {},
    queryFactory: makeFactory(makeFakeQuery()),
  })
  return registry
}

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 'repo1_1',
    num: 1,
    repo_id: 'repo1',
    title: 'Test task',
    status: 'open',

    agent_ids: [],
    last_event_id: 5,
    created_at: 0,
    updated_at: 0,
    closed_at: null,
    is_recurring: false,
    recurrence_rule: null,
    dtstart: null,
    last_triggered_at: null,
    recurring_agent_ids: [],
    next_run_at: null,
    workflow_stage: 'discussing',
    privileged_mode: false,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getTask).mockReturnValue(undefined)
  vi.mocked(getFirstTaskEventId).mockReturnValue(0)
  vi.mocked(listTaskEvents).mockReturnValue([])
  vi.mocked(listTaskEventsForWire).mockResolvedValue([])
})

// ─── subscribe-task 主路径 ─────────────────────────────────────────

describe('handleStreamWebSocket — subscribe-task', () => {
  it('replies subscribe-task-response.ok with firstAvailableEventId=0 for new task', () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    vi.mocked(getFirstTaskEventId).mockReturnValue(0)
    vi.mocked(listTaskEvents).mockReturnValue([])

    const registry = setupRegistry()
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe-task', requestId: 'r1', taskId: 'repo1_1' })

    expect(ws.sent.length).toBe(1)
    expect(ws.sent[0]).toEqual({
      type: 'subscribe-task-response',
      requestId: 'r1',
      ok: true,
      result: { firstAvailableEventId: 0 },
    })
    expect(getTask).toHaveBeenCalledWith(expect.anything(), 'repo1_1')
  })

  it('returns TaskNotFound for unknown taskId', () => {
    vi.mocked(getTask).mockReturnValue(undefined)

    const registry = setupRegistry()
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe-task', requestId: 'r2', taskId: 'ghost' })

    expect(ws.sent.length).toBe(1)
    expect(ws.sent[0]).toEqual({
      type: 'subscribe-task-response',
      requestId: 'r2',
      ok: false,
      error: {
        code: 'TaskNotFound',
        message: expect.stringContaining('ghost') as unknown as string,
      },
    })
  })

  it('replays wire-enriched events after lastEventId', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    vi.mocked(getFirstTaskEventId).mockReturnValue(1)
    const events: TaskEvent[] = [
      {
        id: 6,
        task_id: 'repo1_1',
        type: 'comment',
        author_id: null,
        author_type: 'human',
        created_at: 0,
        content: 'hi',
      },
      {
        id: 7,
        task_id: 'repo1_1',
        type: 'comment',
        author_id: null,
        author_type: 'human',
        created_at: 0,
        content: 'second',
      },
    ]
    vi.mocked(listTaskEventsForWire).mockResolvedValue(events)

    const registry = setupRegistry()
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({
      type: 'subscribe-task',
      requestId: 'r3',
      taskId: 'repo1_1',
      lastEventId: 5,
    })

    await vi.waitFor(() => expect(ws.sent).toHaveLength(3))
    expect(listTaskEventsForWire).toHaveBeenCalledWith('repo1_1', 5)
    // 0: subscribe-task-response, 1: event(id=6), 2: event(id=7)
    expect(ws.sent.length).toBe(3)
    expect((ws.sent[0] as { type: string }).type).toBe('subscribe-task-response')
    expect((ws.sent[1] as { type: string; event: { id: number } }).event.id).toBe(6)
    expect((ws.sent[2] as { type: string; event: { id: number } }).event.id).toBe(7)
  })

  it('buffers live events until the enriched replay has been sent in ID order', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    let resolveReplay: (events: TaskEvent[]) => void
    const replay = new Promise<TaskEvent[]>((resolve) => {
      resolveReplay = resolve
    })
    vi.mocked(listTaskEventsForWire).mockReturnValue(replay)

    const registry = setupRegistry()
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe-task', requestId: 'r-buffer', taskId: 'repo1_1', lastEventId: 5 })

    broadcastToTaskSubscribers('repo1_1', {
      id: 7,
      task_id: 'repo1_1',
      type: 'comment',
      author_id: null,
      author_type: 'human',
      created_at: 0,
      content: 'live after replay snapshot',
    })
    resolveReplay!([
      {
        id: 6,
        task_id: 'repo1_1',
        type: 'comment',
        author_id: null,
        author_type: 'human',
        created_at: 0,
        content: 'replay',
      },
    ])

    await vi.waitFor(() => expect(ws.sent).toHaveLength(3))
    expect((ws.sent[1] as { event: { id: number } }).event.id).toBe(6)
    expect((ws.sent[2] as { event: { id: number } }).event.id).toBe(7)
  })

  it('pushes new TaskEvents via listener after subscribe', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    vi.mocked(getFirstTaskEventId).mockReturnValue(0)
    vi.mocked(listTaskEvents).mockReturnValue([])

    const registry = setupRegistry()
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe-task', requestId: 'r1', taskId: 'repo1_1' })
    await vi.waitFor(() => expect(ws.sent).toHaveLength(1))
    const before = ws.sent.length

    const event: TaskEvent = {
      id: 8,
      task_id: 'repo1_1',
      type: 'comment',
      author_id: null,
      author_type: 'human',
      created_at: 0,
      content: 'live',
    }
    broadcastToTaskSubscribers('repo1_1', event)

    expect(ws.sent.length).toBe(before + 1)
    expect((ws.sent[before] as { type: string }).type).toBe('task-event')
    expect((ws.sent[before] as { event: { id: number } }).event.id).toBe(8)
  })

  it('does NOT push to unsubscribed tasks', () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    vi.mocked(getFirstTaskEventId).mockReturnValue(0)
    vi.mocked(listTaskEvents).mockReturnValue([])

    const registry = setupRegistry()
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe-task', requestId: 'r1', taskId: 'repo1_1' })
    const before = ws.sent.length

    broadcastToTaskSubscribers('repo2_2', {
      id: 1,
      task_id: 'repo2_2',
      type: 'comment',
      author_id: null,
      author_type: 'human',
      created_at: 0,
      content: 'other task',
    })

    expect(ws.sent.length).toBe(before)
  })
})

// ─── unsubscribe-task ─────────────────────────────────────────────

describe('handleStreamWebSocket — unsubscribe-task', () => {
  it('removes listener on unsubscribe-task', () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    vi.mocked(getFirstTaskEventId).mockReturnValue(0)
    vi.mocked(listTaskEvents).mockReturnValue([])

    const registry = setupRegistry()
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe-task', requestId: 'r1', taskId: 'repo1_1' })

    ws.recv({ type: 'unsubscribe-task', requestId: 'r2', taskId: 'repo1_1' })
    const lastResponse = ws.sent[ws.sent.length - 1]
    expect(lastResponse).toEqual({
      type: 'unsubscribe-task-response',
      requestId: 'r2',
      ok: true,
    })

    const before = ws.sent.length
    broadcastToTaskSubscribers('repo1_1', {
      id: 99,
      task_id: 'repo1_1',
      type: 'comment',
      author_id: null,
      author_type: 'human',
      created_at: 0,
      content: 'after unsubscribe',
    })
    expect(ws.sent.length).toBe(before) // 不再推送
  })

  it('同一 WS 对同一 taskId 重复 subscribe 不累积 listener', async () => {
    // Bug #7: 重复 subscribe 覆盖 taskSubscriptions 条目但旧 listener 残留全局 Map
    vi.mocked(getTask).mockReturnValue(makeTask())
    vi.mocked(getFirstTaskEventId).mockReturnValue(0)
    vi.mocked(listTaskEvents).mockReturnValue([])

    const registry = setupRegistry()
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)

    // 第一次 subscribe
    ws.recv({ type: 'subscribe-task', requestId: 'r1', taskId: 'repo1_1' })
    await vi.waitFor(() => expect(ws.sent).toHaveLength(1))
    const afterFirst = ws.sent.length

    // 第二次 subscribe（同一 taskId，同一 WS）
    ws.recv({ type: 'subscribe-task', requestId: 'r2', taskId: 'repo1_1' })
    await vi.waitFor(() => expect(ws.sent).toHaveLength(2))
    // 应有两次 subscribe-task-response（无重复 listener 导致重复推送）
    const afterSecond = ws.sent.length
    expect(afterSecond).toBe(afterFirst + 1)

    // 广播事件 → 只推送一次（旧 listener 已被 unregister）
    ws.sent = []
    broadcastToTaskSubscribers('repo1_1', {
      id: 99,
      task_id: 'repo1_1',
      type: 'comment',
      author_id: null,
      author_type: 'human',
      created_at: 0,
      content: 'after re-subscribe',
    })
    expect(ws.sent.length).toBe(1)
    expect((ws.sent[0] as { type: string }).type).toBe('task-event')
    expect((ws.sent[0] as { event: { id: number } }).event.id).toBe(99)
  })

  it('cleans up task subscriptions on ws close', () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    vi.mocked(getFirstTaskEventId).mockReturnValue(0)
    vi.mocked(listTaskEvents).mockReturnValue([])

    const registry = setupRegistry()
    const ws = new FakeWebSocket()
    handleStreamWebSocket(ws as unknown as WebSocket, makeReq(), registry)
    ws.recv({ type: 'subscribe-task', requestId: 'r1', taskId: 'repo1_1' })

    ws.closeConn()

    const sendCountBefore = (ws.send as ReturnType<typeof vi.fn>).mock.calls.length
    broadcastToTaskSubscribers('repo1_1', {
      id: 100,
      task_id: 'repo1_1',
      type: 'comment',
      author_id: null,
      author_type: 'human',
      created_at: 0,
      content: 'after close',
    })
    const sendCountAfter = (ws.send as ReturnType<typeof vi.fn>).mock.calls.length
    expect(sendCountAfter).toBe(sendCountBefore)
  })
})

// ─── task-event per-task 推送隔离 ─────────────────────────────────

describe('handleStreamWebSocket — per-task 推送隔离', () => {
  it('订阅者收到 task-event，未订阅者收不到', async () => {
    vi.mocked(getTask).mockReturnValue(makeTask())
    vi.mocked(getFirstTaskEventId).mockReturnValue(0)
    vi.mocked(listTaskEvents).mockReturnValue([])

    const registry = setupRegistry()
    const wsSub = new FakeWebSocket()
    const wsNoSub = new FakeWebSocket()
    handleStreamWebSocket(wsSub as unknown as WebSocket, makeReq(), registry)
    handleStreamWebSocket(wsNoSub as unknown as WebSocket, makeReq(), registry)

    wsSub.recv({ type: 'subscribe-task', requestId: 'r1', taskId: 'repo1_1' })
    await vi.waitFor(() => expect(wsSub.sent).toHaveLength(1))

    const beforeSub = wsSub.sent.length
    const beforeNoSub = wsNoSub.sent.length

    broadcastToTaskSubscribers('repo1_1', {
      id: 50,
      task_id: 'repo1_1',
      type: 'comment',
      author_id: null,
      author_type: 'human',
      created_at: 0,
      content: 'isolated',
    })

    expect(wsSub.sent.length).toBe(beforeSub + 1)
    expect(wsNoSub.sent.length).toBe(beforeNoSub)
  })
})
