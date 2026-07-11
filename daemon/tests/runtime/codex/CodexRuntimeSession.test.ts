/**
 * CodexRuntimeSession 事件处理测试
 *
 * 使用 TurnOrientedSession 基类的 launchTurn/steer 原语，
 * mock client.onEvent + client.turn.start + client.turn.steer。
 *
 * 覆盖 6 个竞态场景：
 * 1. pre-start buffer: start resolve 前收到 item/completed → 不丢
 * 2. steer 成功: running 态 prompt() → steer → steered-turn
 * 3. stale expectedTurnId → steer false → fallback 新 turn
 * 4. steer RPC 错误(非 stale) → failed + dead
 * 5. interrupt → status=interrupted → markTurnEnded
 * 6. close → unsubscribe + client.close
 */

import { describe, expect, it, vi } from 'vitest'
import { CodexRuntimeSession } from '../../../src/runtime/codex/CodexRuntimeSession'

interface StoredListener {
  method: string
  listener: (ev: { method: string; params: Record<string, unknown> }) => void
}

function makeMockClient() {
  const listeners: StoredListener[] = []
  const turnStart = vi.fn()
  const turnSteer = vi.fn()
  const turnInterrupt = vi.fn()
  const clientClose = vi.fn()

  return {
    listeners,
    turnStart,
    turnSteer,
    turnInterrupt,
    clientClose,
    mock: {
      onEvent: vi.fn((method: string, listener: StoredListener['listener']) => {
        listeners.push({ method, listener })
        return vi.fn() // unsubscribe function
      }),
      turn: {
        start: turnStart,
        steer: turnSteer,
        interrupt: turnInterrupt,
      },
      close: clientClose,
    },
  }
}

function fireEvent(
  listeners: StoredListener[],
  method: string,
  params: Record<string, unknown>,
): void {
  for (const l of listeners) {
    if (l.method === method) {
      // mirror onNotification format
      l.listener({ method, params } as never)
    }
  }
}

async function collectMessages(session: CodexRuntimeSession): Promise<unknown[]> {
  const msgs: unknown[] = []
  for await (const msg of session.messages()) {
    msgs.push(msg)
    if (msg && (msg as Record<string, unknown>).type === 'result') break
    if (msgs.length >= 20) break
  }
  return msgs
}

describe('CodexRuntimeSession (TurnOrientedSession)', () => {
  // ── 场景 1: pre-start buffer ──────────────────────────────────
  it('pre-start buffer: event before turn.start resolves must not be lost', async () => {
    const { listeners, turnStart, mock } = makeMockClient()

    // turn.start 延迟 resolve，模拟慢启动
    let resolveStart: (v: unknown) => void = () => {}
    turnStart.mockReturnValue(
      new Promise((r) => {
        resolveStart = r
      }),
    )

    const session = new CodexRuntimeSession({
      sessionId: 'test-pre',
      client: mock as never,
      threadId: 'thread-1',
    })

    // 触发 prompt → launchTurn
    const promptPromise = session.prompt({ text: 'hello' })

    // 此时 turn.start 被调用但未 resolve
    // 在 resolve 前发送一个 item/completed 事件
    fireEvent(listeners, 'item/completed', {
      item: { type: 'userMessage', id: 'msg-pre', content: [] },
      threadId: 'thread-1',
      turnId: 'turn-pre',
    })

    // 同时发送 turn/completed（fast turn 场景）
    fireEvent(listeners, 'turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'turn-pre', status: 'completed', error: null },
    })

    // 现在 resolve turn.start
    resolveStart({ turn: { id: 'turn-pre', status: 'inProgress', items: [] } })

    await expect(promptPromise).resolves.toEqual({ disposition: 'started-turn' })

    // 收集消息 — 被缓冲的消息应该被 consume
    const msgs = await collectMessages(session)
    expect(msgs.length).toBeGreaterThanOrEqual(2) // userMessage item + result

    session.close().catch(() => {})
  })

  // ── 场景 2: steer 成功 ────────────────────────────────────────
  it('steer success: running prompt() → steer → steered-turn', async () => {
    const { listeners, turnStart, turnSteer, mock } = makeMockClient()

    // 第一个 turn 正常启动，但不立即完成
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    turnSteer.mockResolvedValueOnce({ turnId: 'turn-1' })

    const session = new CodexRuntimeSession({
      sessionId: 'test-steer',
      client: mock as never,
      threadId: 'thread-1',
    })

    // 起第一个 turn
    const r1 = await session.prompt({ text: 'task 1' })
    expect(r1).toEqual({ disposition: 'started-turn' })

    // turn 运行中 — steer
    const r2 = await session.prompt({ text: 'inject mid-turn' })
    expect(r2).toEqual({ disposition: 'steered-turn' })

    // steer 被调用了
    expect(turnSteer).toHaveBeenCalledWith(expect.objectContaining({ expectedTurnId: 'turn-1' }))

    // 完成 turn
    fireEvent(listeners, 'turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'turn-1', status: 'completed', error: null },
    })

    await collectMessages(session)

    session.close().catch(() => {})
  })

  // ── 场景 3: stale expectedTurnId → fallback 新 turn ───────────
  it('stale expectedTurnId: steer false → fallback launchTurn', async () => {
    const { listeners, turnStart, turnSteer, mock } = makeMockClient()

    // 第一个 turn
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    // steer 失败 — turn 已结束
    turnSteer.mockRejectedValueOnce(new Error('no active turn to steer'))

    const session = new CodexRuntimeSession({
      sessionId: 'test-stale',
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ text: 'task 1' })
    expect(turnStart).toHaveBeenCalledTimes(1)

    // 标记 turn 已结束
    fireEvent(listeners, 'turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'turn-1', status: 'completed', error: null },
    })
    // give time for markTurnEnded
    await new Promise((r) => setTimeout(r, 10))

    // steer 会返回 false，base 兜底 launchTurn
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-2', status: 'inProgress' as const, items: [] },
    })

    const r2 = await session.prompt({ text: 'task 2' })
    // base 在 steer 返回 false 后会 fallback 到 launchTurn，返回 started-turn
    // 注意：steer 错误 msg 匹配我们的保守逻辑 → 返回 false 而不是 throw
    // Actually looking at the steer implementation: it only returns false for
    // specific messages. 'no active turn to steer' matches → returns false
    // Then base falls through to launchTurn → started-turn
    expect(r2).toEqual({ disposition: 'started-turn' })
    expect(turnStart).toHaveBeenCalledTimes(2)

    session.close().catch(() => {})
  })

  // ── 场景 4: steer RPC 错误(非 stale) → failed + dead ─────────
  it('steer non-stale error: throw → failed disposition', async () => {
    const { turnStart, turnSteer, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    // RPC 传输错误 — 不是 optimistic lock 失败
    turnSteer.mockRejectedValueOnce(new Error('RPC timeout'))

    const session = new CodexRuntimeSession({
      sessionId: 'test-rpc-err',
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ text: 'task 1' })

    // steer 会 throw RPC timeout — base 应该返回 failed
    const r2 = await session.prompt({ text: 'inject' })
    // RPC timeout is NOT a stale/optimistic lock error → steer throws → base returns failed
    expect(r2).toEqual({ disposition: 'failed', reason: 'RPC timeout' })

    session.close().catch(() => {})
  })

  // ── 场景 5: interrupt → status=interrupted → markTurnEnded ────
  it('interrupt: after interrupted, status returns to idle and accepts new turn', async () => {
    const { listeners, turnStart, turnInterrupt, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })
    turnInterrupt.mockResolvedValueOnce(undefined)

    const session = new CodexRuntimeSession({
      sessionId: 'test-int',
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ text: 'task 1' })

    // interrupt → app-server sends turn/completed interrupted
    await session.interrupt()
    expect(turnInterrupt).toHaveBeenCalledWith(expect.objectContaining({ turnId: 'turn-1' }))

    fireEvent(listeners, 'turn/completed', {
      threadId: 'thread-1',
      turn: { id: 'turn-1', status: 'interrupted', error: null },
    })

    // 等事件处理完成
    await new Promise((r) => setTimeout(r, 10))

    // session 应该回到 idle 状态，可以接受新 turn
    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-2', status: 'inProgress' as const, items: [] },
    })
    const r2 = await session.prompt({ text: 'task 2' })
    expect(r2).toEqual({ disposition: 'started-turn' })
    expect(turnStart).toHaveBeenCalledTimes(2)

    session.close().catch(() => {})
  })

  // ── 场景 6: close → unsubscribe + client.close ─────────────────
  it('close: unsubscribe all events and call client.close', async () => {
    const { listeners, turnStart, clientClose, mock } = makeMockClient()

    turnStart.mockResolvedValueOnce({
      turn: { id: 'turn-1', status: 'inProgress' as const, items: [] },
    })

    const session = new CodexRuntimeSession({
      sessionId: 'test-close',
      client: mock as never,
      threadId: 'thread-1',
    })

    await session.prompt({ text: 'task 1' })
    expect(listeners.length).toBeGreaterThan(0)

    await session.close()
    expect(clientClose).toHaveBeenCalled()

    // 关闭后不应该再处理事件
    const msgs = await collectMessages(session)
    expect(msgs.length).toBe(0)

    session.close().catch(() => {})
  })
})
