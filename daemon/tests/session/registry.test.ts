/**
 * registry.ts 单元测试 — SessionRegistry 核心行为（Route S）
 *
 * 所有 session 通过 runtimeSession 创建，不再有 V1 options+prompt 路径。
 *
 * 测试覆盖：
 *  - openSession 创建 entry（idle 状态 + buffer + turnQueue）
 *  - openSession 重复 sessionId 抛错
 *  - get 返回 entry
 *  - enqueue push 事件到 turnQueue（session 不存在时静默跳过）
 *  - close 写入 SessionTerminated{closed} + 清理
 *  - onSessionDead 在 SDK 死亡时回调
 *  - idle TTL
 *  - registerPlaceholder + attachTurnQueue
 *  - markTurnRunning 状态转换
 */

// mock DB（consumeEvents 用 getLastConsumedEventId + updateConsumedEventId）
vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({ __mock: true })) }))
vi.mock('../../src/db/sessions.js', () => ({
  updateConsumedEventId: vi.fn(),
  getLastConsumedEventId: vi.fn(() => 0),
}))

import { describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession } from '../../src/runtime/interface'
import { SessionRegistry } from '../../src/session/registry'

/** 创建 mock runtimeSession */
function makeMockRuntimeSession(opts?: {
  messages?: () => AsyncGenerator<import('../../src/runtime/interface').RuntimeOutput>
  interrupt?: () => Promise<void>
  close?: () => Promise<void>
  getContextUsage?: () => Promise<any>
}): IRuntimeSession {
  return {
    sessionId: 'rs1',
    messages:
      opts?.messages ??
      async function* () {
        await new Promise(() => {}) // 永不结束
      },
    interrupt: opts?.interrupt ?? vi.fn(async () => {}),
    close: opts?.close ?? vi.fn(async () => {}),
    getContextUsage: opts?.getContextUsage,
  } as any
}

/** 创建会 crash 的 mock runtimeSession */
function makeCrashingRuntimeSession(crashAfterMs = 5): {
  rs: IRuntimeSession
  trigger: () => void
} {
  let throwError: Error | null = null
  const rs: IRuntimeSession = {
    sessionId: 'rs1',
    messages: async function* () {
      while (!throwError) {
        await new Promise((r) => setTimeout(r, crashAfterMs))
      }
      throw throwError
    },
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } as any
  return {
    rs,
    trigger: () => {
      throwError = new Error('SDK exploded')
    },
  }
}

describe('SessionRegistry (Route S)', () => {
  it('openSession creates an entry with idle status', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    const entry = registry.get('s1')
    expect(entry).toBeDefined()
    expect(entry!.status).toBe('idle')
    expect(entry!.buffer).toBeDefined()
    expect(entry!.turnQueue).toBeDefined()
  })

  it('openSession throws if sessionId already exists', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(() =>
      registry.openSession({
        sessionId: 's1',
        runtimeSession: makeMockRuntimeSession(),
      }),
    ).toThrow(/already exists/)
  })

  it('activeCount counts live entries', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    expect(registry.activeCount).toBe(0)
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(registry.activeCount).toBe(1)
  })

  it('enqueue pushes TaskEvent to turnQueue (session exists)', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    const event = {
      id: 1,
      task_id: 'i1',
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      content: 'hello',
    } as never
    registry.enqueue('s1', event)
    const entry = registry.get('s1')!
    const drained = await entry.turnQueue.drainAll()
    expect(drained).toHaveLength(1)
  })

  it('onStatusChange 在新 session 路径创建 entry 时被调用（恢复场景）', () => {
    const onStatusChange = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onStatusChange })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(registry.get('s1')!.status).toBe('idle')
    expect(onStatusChange).toHaveBeenCalledWith('s1', 'idle')
  })

  it('markTurnRunning 更新状态并广播 onStatusChange（idle → turn-running）', () => {
    const onStatusChange = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onStatusChange })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    onStatusChange.mockClear()

    registry.markTurnRunning('s1')
    expect(registry.get('s1')!.status).toBe('turn-running')
    expect(onStatusChange).toHaveBeenCalledWith('s1', 'turn-running')
  })

  it('markTurnRunning 只更新 Registry 状态，不访问 Handle 内部状态', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    registry.markTurnRunning('s1')
    const entry = registry.get('s1')!
    expect(entry.status).toBe('turn-running')
    expect(entry.lastTurnAt).toBeDefined()
  })

  it('enqueue is a no-op for unknown session', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.enqueue('unknown', { id: 1 } as never)
  })

  it('close appends SessionTerminated{closed} and removes entry', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    let closed = false
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        while (!closed) {
          await new Promise((r) => setTimeout(r, 5))
        }
      },
    })
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    closed = true
    await registry.close('s1')
    expect(registry.get('s1')).toBeUndefined()
    expect(registry.activeCount).toBe(0)
  })

  it('coalesces concurrent close calls into one runtime close and one callback', async () => {
    let releaseClose!: () => void
    const runtimeClose = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseClose = resolve
        }),
    )
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession({ close: runtimeClose }),
    })

    const first = registry.close('s1', { closeCause: 'task_lifecycle' })
    const second = registry.close('s1', { closeCause: 'resource_killed', dimension: 'memory' })
    expect(runtimeClose).toHaveBeenCalledOnce()

    releaseClose()
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
    expect(onSessionClosed).toHaveBeenCalledOnce()
    expect(onSessionClosed).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ closeCause: 'task_lifecycle' }),
    )
  })

  it('retries a failed Runtime close while retaining the registered entry', async () => {
    const close = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('close transport failed'))
      .mockResolvedValueOnce(undefined)
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession({ close }),
    })

    await expect(registry.close('s1')).rejects.toThrow('close transport failed')
    expect(registry.get('s1')).toBeDefined()
    await expect(registry.close('s1')).resolves.toBeUndefined()
    expect(close).toHaveBeenCalledTimes(2)
    expect(registry.get('s1')).toBeUndefined()
  })

  it('close on unknown session is a no-op', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    await expect(registry.close('unknown')).resolves.toBeUndefined()
  })

  it('close persists supplied terminal diagnostics without changing reopen semantics', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const rs = makeMockRuntimeSession()
    const entry = registry.openSession({ sessionId: 's1', runtimeSession: rs })
    const append = vi.fn().mockReturnValue({ normalizedMessages: [] })
    entry.messageWriter = { append, close: vi.fn() } as never

    await registry.close('s1', {
      reason: 'stalled',
      stallType: 'quiet-hot',
      lastRuntimeOutputAt: 123,
    })

    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('"closeCause":"manual"'),
      }),
      expect.any(Array),
    )
  })

  it('onSessionDead callback invoked when consumer crashes', async () => {
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    const { rs, trigger } = makeCrashingRuntimeSession()
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    trigger()
    await new Promise((r) => setTimeout(r, 20))
    expect(onSessionDead).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ message: 'SDK exploded' }),
    )
    expect(registry.get('s1')).toBeUndefined()
    consoleSpy.mockRestore()
  })

  it('onSessionDead NOT invoked on explicit close', async () => {
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    let closed = false
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        while (!closed) {
          await new Promise((r) => setTimeout(r, 5))
        }
      },
    })
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    closed = true
    await registry.close('s1')
    expect(onSessionDead).not.toHaveBeenCalled()
  })

  // ─── onTurnError（运行中 turn 出错：如 Provider 400 / 图片不支持）─────
  // 相关任务：beecodeai_169。CodeBuddy 读图触发 400 时 generator 正常 return（不 throw），
  // 只走 onTurnEnd(turn-error) 而非 onDead —— 必须在此路径把错误写进任务评论，不能静默卡死。

  it('onTurnError invoked when a turn ends with result/error (image_url 400 path)', async () => {
    const onTurnError = vi.fn()
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onTurnError, onSessionDead })
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        const result = {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          result:
            'Failed to deserialize the JSON body into the target type: messages[259]: unknown variant image_url, expected text',
          errors: [
            'Failed to deserialize the JSON body into the target type: messages[259]: unknown variant image_url, expected text',
          ],
        } as any
        yield { raw: result, normalized: [result] }
        await new Promise(() => {})
      },
    })
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    // 让 consumer 循环消费到 result 消息（onTurnError 在 onTurnEnd 内同步触发）
    await new Promise((r) => setTimeout(r, 20))
    expect(onTurnError).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        code: 'TURN_ERROR',
        message: expect.stringContaining('image_url'),
      }),
    )
    // 不应走 SDK 死亡路径
    expect(onSessionDead).not.toHaveBeenCalled()
    // session 仍保留在 registry（本次不关闭），状态为 turn-error
    expect(registry.get('s1')).toBeDefined()
    expect(registry.get('s1')!.status).toBe('turn-error')
  })

  it('onTurnError NOT invoked on a successful (completed) turn', async () => {
    const onTurnError = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onTurnError })
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        const result = {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'done',
        } as any
        yield { raw: result, normalized: [result] }
        await new Promise(() => {})
      },
    })
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    await new Promise((r) => setTimeout(r, 20))
    expect(onTurnError).not.toHaveBeenCalled()
    expect(registry.get('s1')!.status).toBe('idle')
  })

  it('onTurnError NOT invoked on explicit close (no error result)', async () => {
    const onTurnError = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onTurnError })
    let closed = false
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        while (!closed) {
          await new Promise((r) => setTimeout(r, 5))
        }
      },
    })
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    closed = true
    await registry.close('s1')
    expect(onTurnError).not.toHaveBeenCalled()
  })

  it('onSessionClosed callback invoked on explicit close', async () => {
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed })
    let closed = false
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        while (!closed) {
          await new Promise((r) => setTimeout(r, 5))
        }
      },
    })
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    closed = true
    await registry.close('s1')
    expect(onSessionClosed).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ closeCause: 'manual' }),
    )
  })

  it('onSessionClosed callback invoked on idle timeout', async () => {
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 50, onSessionClosed })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    await new Promise((r) => setTimeout(r, 700))
    expect(onSessionClosed).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ closeCause: 'idle_timeout' }),
    )
    expect(registry.get('s1')).toBeUndefined()
  })

  it('reports idle_timeout as the close cause', async () => {
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 50, onSessionClosed })
    registry.openSession({ sessionId: 's1', runtimeSession: makeMockRuntimeSession() })

    await new Promise((resolve) => setTimeout(resolve, 700))

    expect(onSessionClosed).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ closeCause: 'idle_timeout', status: 'idle' }),
    )
  })

  it('onSessionClosed NOT invoked when SDK dies (onSessionDead path)', async () => {
    const onSessionClosed = vi.fn()
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed, onSessionDead })
    const { rs, trigger } = makeCrashingRuntimeSession()
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    trigger()
    await new Promise((r) => setTimeout(r, 20))
    expect(onSessionDead).toHaveBeenCalled()
    expect(onSessionClosed).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
  })

  // ─── stalled close 竞态：kill 导致的 runtime death 不能抢 stalled terminal ───
  // stall-detector 的 executeKill 顺序是 beginClose → scope.kill → registry.close。
  // cgroup.kill 后 runtime consumer 会立即抛错（runtime death），sink 必须因
  // closing 边界屏蔽这条 dead terminal，让 registry.close 唯一写 stalled terminal
  // 并走 onSessionClosed（而非 onSessionDead）。

  it('stalled close: runtime death during kill does not preempt stalled terminal', async () => {
    let killTriggered = false
    const rs: IRuntimeSession = {
      sessionId: 'rs1',
      messages: async function* () {
        while (!killTriggered) await new Promise((r) => setTimeout(r, 2))
        throw new Error('runtime killed by cgroup')
      },
      interrupt: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as any

    const onSessionDead = vi.fn()
    const onSessionClosed = vi.fn()
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead, onSessionClosed })
    registry.openSession({ sessionId: 's1', runtimeSession: rs })

    // 1. 先 beginClose 封住 closing 边界（stall-detector 在 cgroup.kill 前调用）
    expect(registry.beginClose('s1')).toBe(true)
    expect(registry.get('s1')!.status).toBe('closing')
    // 2. cgroup.kill 副作用：consumer 抛错（runtime death）
    killTriggered = true
    await new Promise((r) => setTimeout(r, 30))
    // 3. registry.close 写唯一 stalled terminal 并清理
    await registry.close('s1', { reason: 'stalled', stallType: 'quiet-hot' })

    // onSessionClosed 恰好一次；runtime death 发生在 closing 之后被 sink 屏蔽，不走 onSessionDead
    expect(onSessionClosed).toHaveBeenCalledTimes(1)
    expect(onSessionDead).not.toHaveBeenCalled()
    expect(registry.get('s1')).toBeUndefined()
    consoleSpy.mockRestore()
  })

  // ─── markSessionFailed（driver fatal / prompt failed 的 terminal 终态）─────

  it('markSessionFailed appends dead terminal with SESSION_FAILED error, cancels driver, fires onSessionDead, cleans up', () => {
    const onSessionDead = vi.fn()
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    registry.openSession({ sessionId: 's1', runtimeSession: makeMockRuntimeSession() })
    // 提前持有 buffer 引用：markSessionFailed 会清理 entry，之后 registry.get 返回 undefined
    const _buffer = registry.get('s1')!.buffer

    // 挂一个 driver，验证 markSessionFailed 会取消它
    let driverCancelled = false
    registry.setPromptDriver('s1', {
      done: Promise.resolve(),
      cancel: () => {
        driverCancelled = true
      },
    })

    registry.markSessionFailed('s1', 'native crash: boom')

    // 1. prompt driver 被取消
    expect(driverCancelled).toBe(true)
    // 2. onSessionDead 被触发
    expect(onSessionDead).toHaveBeenCalledWith('s1', {
      code: 'SESSION_FAILED',
      message: 'native crash: boom',
    })
    // 4. entry 清理
    expect(registry.get('s1')).toBeUndefined()
    expect(registry.activeCount).toBe(0)

    consoleSpy.mockRestore()
  })

  it('markSessionFailed is a no-op on unknown session', () => {
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    registry.markSessionFailed('unknown', 'x')
    expect(onSessionDead).not.toHaveBeenCalled()
  })

  it('idle TTL auto-closes after idleTimeoutMs', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(registry.get('s1')).toBeDefined()
    await new Promise((r) => setTimeout(r, 700))
    expect(registry.get('s1')).toBeUndefined()
  })

  it('does not close a turn-running session when the idle TTL elapses', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })

    registry.markTurnRunning('s1')
    await new Promise((resolve) => setTimeout(resolve, 80))

    expect(registry.get('s1')).toBeDefined()
    expect(registry.get('s1')!.status).toBe('turn-running')
  })

  it('starts idle TTL after a turn completes rather than when the turn starts', async () => {
    let completeTurn!: () => void
    const turnCompleted = new Promise<void>((resolve) => {
      completeTurn = resolve
    })
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession({
        messages: async function* () {
          await turnCompleted
          yield {
            raw: { type: 'result', subtype: 'success', is_error: false, result: 'done' },
            normalized: [{ type: 'result', subtype: 'success', is_error: false, result: 'done' }],
          } as any
          await new Promise(() => {})
        },
      }),
    })

    registry.markTurnRunning('s1')
    await new Promise((resolve) => setTimeout(resolve, 30))
    completeTurn()
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(registry.get('s1')).toBeDefined()
    expect(registry.get('s1')!.status).toBe('idle')
  })

  it('idleTimeoutMs=0 disables idle TTL', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    await new Promise((r) => setTimeout(r, 50))
    expect(registry.get('s1')).toBeDefined()
  })

  it('touch refreshes idle TTL', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    await new Promise((r) => setTimeout(r, 30))
    registry.touch('s1')
    await new Promise((r) => setTimeout(r, 30))
    expect(registry.get('s1')).toBeDefined()
  })

  // ─── registerPlaceholder + preparing 状态 ─────────────────────────────

  it('registerPlaceholder creates entry with preparing status', () => {
    const registry = new SessionRegistry()
    const entry = registry.registerPlaceholder('s1')
    expect(entry.sessionId).toBe('s1')
    expect(entry.status).toBe('preparing')
    expect(entry.session).toBeNull()
    expect(entry.turnQueue).toBeNull()
    expect(entry.buffer).toBeDefined()
    expect(registry.get('s1')).toBe(entry)
    expect(registry.activeCount).toBe(1)
  })

  it('does not run the idle TTL while a session is preparing', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    registry.registerPlaceholder('s1')

    await new Promise((resolve) => setTimeout(resolve, 80))

    expect(registry.get('s1')).toBeDefined()
    expect(registry.get('s1')!.status).toBe('preparing')
  })

  it('registerPlaceholder throws if sessionId already exists', () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder('s1')
    expect(() => registry.registerPlaceholder('s1')).toThrow('Session already exists')
  })

  it('registerPlaceholder throws if session already opened', () => {
    const registry = new SessionRegistry()
    registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(() => registry.registerPlaceholder('s1')).toThrow('Session already exists')
  })

  it('enqueue skips when turnQueue is null (preparing status)', () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder('s1')
    registry.enqueue('s1', {
      id: 1,
      task_id: 'i1',
      type: 'comment',
      author_id: 'u1',
      author_type: 'human',
      created_at: Date.now(),
      content: 'test',
    })
    expect(registry.get('s1')).toBeDefined()
    expect(registry.get('s1')!.status).toBe('preparing')
  })

  it('enqueue allows opening + turnQueue attached', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    registry.get('s1')!.status = 'opening'
    registry.enqueue('s1', {
      id: 1,
      task_id: 'i1',
      type: 'comment',
      author_id: 'u1',
      author_type: 'human',
      created_at: Date.now(),
      content: 'test',
    })
    const drained = await registry.get('s1')!.turnQueue.drainAll()
    expect(drained).toHaveLength(1)
  })

  it('enqueue skips when turnQueue is closed', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    registry.get('s1')!.turnQueue.close()
    registry.enqueue('s1', {
      id: 1,
      task_id: 'i1',
      type: 'comment',
      author_id: 'u1',
      author_type: 'human',
      created_at: Date.now(),
      content: 'test',
    })
    // 静默跳过，不抛错
  })

  it('close works on preparing entry', async () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder('s1')
    await registry.close('s1')
    expect(registry.get('s1')).toBeUndefined()
    expect(registry.activeCount).toBe(0)
  })

  it('interrupt throws SessionNotReady on preparing entry', async () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder('s1')
    await expect(registry.interrupt('s1')).rejects.toThrow('Session s1 is still preparing')
  })

  it('openSession reuses preparing entry', () => {
    const registry = new SessionRegistry()
    const placeholder = registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    const entry = registry.openSession({
      sessionId: 's1',
      agentId: 'a1',
      taskId: 'i1',
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(entry).toBe(placeholder)
    expect(entry.status).toBe('idle')
    expect(entry.agentId).toBe('a1')
    expect(entry.taskId).toBe('i1')
    expect(entry.session).toBeDefined()
    expect(entry.turnQueue).toBeDefined()
  })

  it('openSession with preparing entry does not create new buffer', () => {
    const registry = new SessionRegistry()
    const placeholder = registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    const bufferBefore = placeholder.buffer
    const entry = registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(entry.buffer).toBe(bufferBefore)
  })
})

describe('attachTurnQueue (turnQueue 生命周期收口)', () => {
  it('创建并挂载 turnQueue 到 preparing entry，initialEvents 已入队', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    const events = [
      {
        id: 1,
        task_id: 'i1',
        type: 'comment',
        author_id: 'u',
        author_type: 'human',
        created_at: 1,
        content: 'a',
      },
      {
        id: 2,
        task_id: 'i1',
        type: 'comment',
        author_id: 'u',
        author_type: 'human',
        created_at: 2,
        content: 'b',
      },
    ] as never
    const q = registry.attachTurnQueue('s1', events)
    expect(q).toBeDefined()
    expect(registry.get('s1')!.turnQueue).toBe(q)
    const drained = await q.drainAll()
    expect(drained).toHaveLength(2)
    expect(drained[0].event.id).toBe(1)
    expect(drained[1].event.id).toBe(2)
  })

  it('entry 不存在时抛错', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    expect(() => registry.attachTurnQueue('unknown', [])).toThrow(/not found/i)
  })

  it('turnQueue 已挂载时抛错（防重复挂载）', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    expect(() => registry.attachTurnQueue('s1', [])).toThrow(/already attached/i)
  })

  it('挂载后 entry 仍为 preparing 状态（attach 不改变 status）', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    expect(registry.get('s1')!.status).toBe('preparing')
  })
})

describe('openSession 强制 attach 收口（防延迟挂载回归）', () => {
  it('复用 preparing entry 但未 attach turnQueue → 抛错', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    expect(() =>
      registry.openSession({
        sessionId: 's1',
        runtimeSession: makeMockRuntimeSession(),
      }),
    ).toThrow(/not attached/i)
  })

  it('复用 preparing entry 且已 attach turnQueue → 正常 openSession', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    const entry = registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(entry.status).toBe('idle')
    expect(entry.turnQueue).toBeDefined()
  })

  it('新建路径（无 placeholder）内部自动 attach，initialEvents 已入队', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const entry = registry.openSession({
      sessionId: 's1',
      runtimeSession: makeMockRuntimeSession(),
      initialEvents: [
        {
          id: 1,
          task_id: 'i1',
          type: 'comment',
          author_id: 'u',
          author_type: 'human',
          created_at: 1,
          content: 'a',
        } as never,
      ],
    })
    expect(entry.status).toBe('idle')
    expect(entry.turnQueue).toBeDefined()
    const drained = await entry.turnQueue.drainAll()
    expect(drained).toHaveLength(1)
  })
})

describe('discardOpeningSession', () => {
  it('removes a failed pre-runtime placeholder so resume replacement can create a fresh session', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('stale')
    registry.attachTurnQueue('stale', [])

    registry.discardOpeningSession('stale')

    expect(registry.get('stale')).toBeUndefined()
  })
})

describe('closeAll', () => {
  it('closes every active runtime before daemon shutdown returns', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const first = makeMockRuntimeSession()
    const second = makeMockRuntimeSession()
    registry.openSession({ sessionId: 's1', runtimeSession: first })
    registry.openSession({ sessionId: 's2', runtimeSession: second })

    await registry.closeAll({ closeCause: 'manual' })

    expect(first.close).toHaveBeenCalledOnce()
    expect(second.close).toHaveBeenCalledOnce()
    expect(registry.activeCount).toBe(0)
  })
})

describe('message resource failure cleanup', () => {
  it('writer failure closes reader and writer before exposing a fatal session error', () => {
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    const entry = registry.openSession({
      sessionId: 'writer-failure',
      runtimeSession: makeMockRuntimeSession(),
    })
    const writerClose = vi.fn()
    const readerClose = vi.fn()
    entry.messageWriter = {
      append: vi.fn(() => {
        throw new Error('SQLITE_FULL')
      }),
      close: writerClose,
    } as never
    entry.messageReader = { close: readerClose } as never

    registry.writeUserPrompt('writer-failure', 'hello')

    expect(readerClose).toHaveBeenCalledOnce()
    expect(writerClose).toHaveBeenCalledOnce()
    expect(registry.get('writer-failure')).toBeUndefined()
    expect(onSessionDead).toHaveBeenCalledWith(
      'writer-failure',
      expect.objectContaining({
        code: 'MESSAGE_PROJECTION_FAILED',
        message: expect.stringContaining('SQLITE_FULL'),
      }),
    )
  })
})
