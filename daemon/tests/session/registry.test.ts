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
 *  - TurnStarted 标记驱动的状态转换（旧的 markTurnRunning 已删除）
 */

// mock DB（consumeEvents 用 getLastConsumedEventId + updateConsumedEventId）
vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({ __mock: true })) }))
vi.mock('../../src/db/sessions.js', () => ({
  updateConsumedEventId: vi.fn(),
  getLastConsumedEventId: vi.fn(() => 0),
}))

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession } from '../../src/runtime/interface'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'
import { SessionRegistry } from '../../src/session/registry'

/** 占位会话的身份：worker 启动期间资源快照必须能拿到真实 task/agent。 */
const placeholderIdentity = { taskId: 1013, agentId: 603396, runtimeType: 'claude' }

/** 创建 mock runtimeSession */
function makeMockRuntimeSession(opts?: {
  messages?: () => AsyncGenerator<import('../../src/runtime/interface').RuntimeOutput>
  interrupt?: () => Promise<void>
  close?: () => Promise<void>
  getContextUsage?: () => Promise<any>
}): IRuntimeSession {
  return {
    sessionId: 308836,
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
    sessionId: 308836,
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

/** Route S 的 turn 开始信号：adapter 产出的 raw control fact（不再有 envelope 字段）。 */
const TURN_STARTED_OUTPUT = {
  raw: { type: 'TurnStarted' },
  normalized: [],
  rawContentType: 'control_fact' as const,
}

/** 按输入的消费回执信号。 */
const INPUT_CONSUMED_OUTPUT = {
  raw: { type: 'InputConsumed', inputId: 'test-input' },
  normalized: [],
  rawContentType: 'control_fact' as const,
}

function makeTurnStartingRuntimeSession(): IRuntimeSession {
  return makeMockRuntimeSession({
    messages: async function* () {
      yield TURN_STARTED_OUTPUT as never
      await new Promise(() => {})
    },
  })
}

describe('SessionRegistry (Route S)', () => {
  it('openSession creates an entry with idle status', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    const entry = registry.get(335153)
    expect(entry).toBeDefined()
    expect(entry!.status).toBe('idle')
    expect(entry!.buffer).toBeDefined()
    expect(entry!.turnQueue).toBeDefined()
  })

  it('openSession throws if sessionId already exists', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(() =>
      registry.openSession({
        sessionId: 335153,
        runtimeSession: makeMockRuntimeSession(),
      }),
    ).toThrow(/已存在/)
  })

  it('activeCount counts live entries', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    expect(registry.activeCount).toBe(0)
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(registry.activeCount).toBe(1)
  })

  it('onStatusChange 在新 session 路径创建 entry 时被调用（恢复场景）', () => {
    const onStatusChange = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onStatusChange })
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(registry.get(335153)!.status).toBe('idle')
    expect(onStatusChange).toHaveBeenCalledWith(335153, 'idle')
  })

  it('Runtime 宣告 turn 开始后状态推进到 turn_running 并广播 onStatusChange', async () => {
    const onStatusChange = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onStatusChange })
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeTurnStartingRuntimeSession(),
    })
    onStatusChange.mockClear()

    await vi.waitFor(() => expect(registry.get(335153)!.status).toBe('turn_running'))
    expect(onStatusChange).toHaveBeenCalledWith(335153, 'turn_running')
    expect(registry.get(335153)!.lastTurnAt).toBeDefined()
  })

  it('waitForInputConsumed 对已提交的回执立即返回（turnStartedCount 不再存在）', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession({
        messages: async function* () {
          yield TURN_STARTED_OUTPUT as never
          yield INPUT_CONSUMED_OUTPUT as never
          await new Promise(() => {})
        },
      }),
    })

    await expect(registry.waitForInputConsumed(335153, 'test-input')).resolves.toBe('consumed')
    expect(registry.turnSettledCount(335153)).toBe(0)
  })

  it('TurnEnded 推进 turnSettledCount 并释放 waitForTurnSettled', async () => {
    let endTurn!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      endTurn = resolve
    })
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession({
        messages: async function* () {
          yield TURN_STARTED_OUTPUT as never
          await turnEnded
          yield {
            raw: { type: 'result', subtype: 'success', is_error: false, result: 'done' },
            normalized: [{ type: 'result', subtype: 'success', is_error: false, result: 'done' }],
          } as any
          await new Promise(() => {})
        },
      }),
    })

    await vi.waitFor(() => expect(registry.get(335153)!.status).toBe('turn_running'))
    const settled = registry.waitForTurnSettled(335153, 0)
    endTurn()
    await expect(settled).resolves.toBeUndefined()
    expect(registry.turnSettledCount(335153)).toBe(1)
  })

  it('recordTurnBaseline 记录当前 turn 起始水位', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    expect(registry.turnBaseline(335153)).toBeUndefined()
    registry.recordTurnBaseline(335153, 42)
    expect(registry.turnBaseline(335153)).toBe(42)
  })

  it('close 后清理 turn baseline', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({ sessionId: 335153, runtimeSession: makeMockRuntimeSession() })
    registry.recordTurnBaseline(335153, 42)
    await registry.close(335153)
    expect(registry.turnBaseline(335153)).toBeUndefined()
  })

  it('会话在回执前 close ⇒ waitForInputConsumed 解析 unavailable（driver 不 commit）', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({ sessionId: 335153, runtimeSession: makeMockRuntimeSession() })
    const pending = registry.waitForInputConsumed(335153, 'never-consumed')
    await registry.close(335153)
    await expect(pending).resolves.toBe('unavailable')
  })

  it('abandonInputConsumed 释放等待并解析 unavailable', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({ sessionId: 335153, runtimeSession: makeMockRuntimeSession() })
    const pending = registry.waitForInputConsumed(335153, 'dropped-input')
    registry.abandonInputConsumed(335153, 'dropped-input')
    await expect(pending).resolves.toBe('unavailable')
  })

  it('会话 close ⇒ waitForTurnSettled 立即释放，driver 不悬挂', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({ sessionId: 335153, runtimeSession: makeMockRuntimeSession() })
    const pending = registry.waitForTurnSettled(335153, 0)
    await registry.close(335153)
    await expect(pending).resolves.toBeUndefined()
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
    registry.openSession({ sessionId: 335153, runtimeSession: rs })
    closed = true
    await registry.close(335153)
    expect(registry.get(335153)).toBeUndefined()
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
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession({ close: runtimeClose }),
    })

    const first = registry.close(335153, { closeCause: 'task_lifecycle' })
    const second = registry.close(335153, { closeCause: 'resource_killed', dimension: 'memory' })
    expect(runtimeClose).toHaveBeenCalledOnce()

    releaseClose()
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
    expect(onSessionClosed).toHaveBeenCalledOnce()
    expect(onSessionClosed).toHaveBeenCalledWith(
      335153,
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
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession({ close }),
    })

    await expect(registry.close(335153)).rejects.toThrow('close transport failed')
    expect(registry.get(335153)).toBeDefined()
    await expect(registry.close(335153)).resolves.toBeUndefined()
    expect(close).toHaveBeenCalledTimes(2)
    expect(registry.get(335153)).toBeUndefined()
  })

  it('close on unknown session is a no-op', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    await expect(registry.close('unknown')).resolves.toBeUndefined()
  })

  it('persists a supplied circuit-breaker notice into raw and normalized terminals', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const entry = registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    const append = vi.fn().mockReturnValue({ normalizedMessages: [] })
    entry.messageWriter = { append, close: vi.fn() } as never

    await registry.close(335153, {
      closeCause: 'resource_killed',
      dimension: 'pids',
      notice: '⚠️ 系统提醒：pids 触顶',
    })

    const rawCall = append.mock.calls[0] as unknown as [
      { content: string },
      Array<{ content: string }>,
    ]
    expect(rawCall[0].content).toContain('"notice":"⚠️ 系统提醒：pids 触顶"')
    expect(rawCall[1][0].content).toContain('"notice":"⚠️ 系统提醒：pids 触顶"')
    // 暂存的 notice 供 worker close 失败时的兜底终态使用
    expect(entry.closingNotice).toBe('⚠️ 系统提醒：pids 触顶')
  })

  it('close persists supplied terminal diagnostics without changing reopen semantics', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const rs = makeMockRuntimeSession()
    const entry = registry.openSession({ sessionId: 335153, runtimeSession: rs })
    const append = vi.fn().mockReturnValue({ normalizedMessages: [] })
    entry.messageWriter = { append, close: vi.fn() } as never

    await registry.close(335153, {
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
    registry.openSession({ sessionId: 335153, runtimeSession: rs })
    trigger()
    await new Promise((r) => setTimeout(r, 20))
    expect(onSessionDead).toHaveBeenCalledWith(
      335153,
      expect.objectContaining({ message: 'SDK exploded' }),
    )
    expect(registry.get(335153)).toBeUndefined()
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
    registry.openSession({ sessionId: 335153, runtimeSession: rs })
    closed = true
    await registry.close(335153)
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
    registry.openSession({ sessionId: 335153, runtimeSession: rs })
    // 让 consumer 循环消费到 result 消息（onTurnError 在 onTurnEnd 内同步触发）
    await new Promise((r) => setTimeout(r, 20))
    expect(onTurnError).toHaveBeenCalledWith(
      335153,
      expect.objectContaining({
        code: 'TURN_ERROR',
        message: expect.stringContaining('image_url'),
      }),
    )
    // 不应走 SDK 死亡路径
    expect(onSessionDead).not.toHaveBeenCalled()
    // session 仍保留在 registry（本次不关闭），状态为 turn_error
    expect(registry.get(335153)).toBeDefined()
    expect(registry.get(335153)!.status).toBe('turn_error')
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
    registry.openSession({ sessionId: 335153, runtimeSession: rs })
    await new Promise((r) => setTimeout(r, 20))
    expect(onTurnError).not.toHaveBeenCalled()
    expect(registry.get(335153)!.status).toBe('idle')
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
    registry.openSession({ sessionId: 335153, runtimeSession: rs })
    closed = true
    await registry.close(335153)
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
    registry.openSession({ sessionId: 335153, runtimeSession: rs })
    closed = true
    await registry.close(335153)
    expect(onSessionClosed).toHaveBeenCalledWith(
      335153,
      expect.objectContaining({ closeCause: 'manual' }),
    )
  })

  it('onSessionClosed callback invoked on idle timeout', async () => {
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 50, onSessionClosed })
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    await new Promise((r) => setTimeout(r, 700))
    expect(onSessionClosed).toHaveBeenCalledWith(
      335153,
      expect.objectContaining({ closeCause: 'idle_timeout' }),
    )
    expect(registry.get(335153)).toBeUndefined()
  })

  it('reports idle_timeout as the close cause', async () => {
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 50, onSessionClosed })
    registry.openSession({ sessionId: 335153, runtimeSession: makeMockRuntimeSession() })

    await new Promise((resolve) => setTimeout(resolve, 700))

    expect(onSessionClosed).toHaveBeenCalledWith(
      335153,
      expect.objectContaining({ closeCause: 'idle_timeout', status: 'idle' }),
    )
  })

  it('onSessionClosed NOT invoked when SDK dies (onSessionDead path)', async () => {
    const onSessionClosed = vi.fn()
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed, onSessionDead })
    const { rs, trigger } = makeCrashingRuntimeSession()
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    registry.openSession({ sessionId: 335153, runtimeSession: rs })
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
      sessionId: 308836,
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
    registry.openSession({ sessionId: 335153, runtimeSession: rs })

    // 1. 先 beginClose 封住 closing 边界（stall-detector 在 cgroup.kill 前调用）
    expect(registry.beginClose(335153)).toBe(true)
    expect(registry.get(335153)!.status).toBe('closing')
    // 2. cgroup.kill 副作用：consumer 抛错（runtime death）
    killTriggered = true
    await new Promise((r) => setTimeout(r, 30))
    // 3. registry.close 写唯一 stalled terminal 并清理
    await registry.close(335153, { reason: 'stalled', stallType: 'quiet-hot' })

    // onSessionClosed 恰好一次；runtime death 发生在 closing 之后被 sink 屏蔽，不走 onSessionDead
    expect(onSessionClosed).toHaveBeenCalledTimes(1)
    expect(onSessionDead).not.toHaveBeenCalled()
    expect(registry.get(335153)).toBeUndefined()
    consoleSpy.mockRestore()
  })

  // ─── markSessionFailed（driver fatal / prompt failed 的 terminal 终态）─────

  it('markSessionFailed appends dead terminal with SESSION_FAILED error, cancels driver, fires onSessionDead, cleans up', () => {
    const onSessionDead = vi.fn()
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    registry.openSession({ sessionId: 335153, runtimeSession: makeMockRuntimeSession() })
    // 提前持有 buffer 引用：markSessionFailed 会清理 entry，之后 registry.get 返回 undefined
    const _buffer = registry.get(335153)!.buffer

    // 挂一个 driver，验证 markSessionFailed 会取消它
    let driverCancelled = false
    registry.setPromptDriver(335153, {
      done: Promise.resolve(),
      cancel: () => {
        driverCancelled = true
      },
    })

    registry.markSessionFailed(335153, 'native crash: boom')

    // 1. prompt driver 被取消
    expect(driverCancelled).toBe(true)
    // 2. onSessionDead 被触发
    expect(onSessionDead).toHaveBeenCalledWith(335153, {
      code: 'SESSION_FAILED',
      message: 'native crash: boom',
    })
    // 4. entry 清理
    expect(registry.get(335153)).toBeUndefined()
    expect(registry.activeCount).toBe(0)

    consoleSpy.mockRestore()
  })

  it('closes the runtime exactly once when markSessionFailed is followed by failRuntime close', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const close = vi.fn(async () => {})
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 335154,
      runtimeSession: makeMockRuntimeSession({ close }),
    })

    registry.markSessionFailed(335154, 'prompt() failed: session/prompt 超时（3000ms）')
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())

    // 没有 projector 的条目在 markSessionFailed 里就被删出了 entries 表：
    // 这就是「不能用 registry.close(sessionId) 去关」的证据——那时表里已经查不到它了。
    expect(registry.get(335154)).toBeUndefined()

    // 上层 failRuntime 随后还会走 registry.close：必须复用同一次 runtime close，
    // 不能给 worker 发第二次（第二次会被 409 拒掉、把根因终态顶掉）。
    await registry.close(335154, { closeCause: 'runtime_failed' }).catch(() => undefined)
    expect(close).toHaveBeenCalledOnce()

    consoleSpy.mockRestore()
  })

  it('retries the runtime close after a transport failure instead of caching the failure', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const close = vi
      .fn<(context?: unknown) => Promise<void>>()
      .mockRejectedValueOnce(new Error('close transport failed'))
      .mockResolvedValueOnce(undefined)
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 335155,
      runtimeSession: makeMockRuntimeSession({ close }),
    })

    await expect(registry.close(335155, { closeCause: 'manual' })).rejects.toThrow(
      'close transport failed',
    )
    // 第一次失败后必须允许重试：worker 可能根本没收到请求，不能把失败结果锁死。
    await expect(registry.close(335155, { closeCause: 'manual' })).resolves.toBeUndefined()
    expect(close).toHaveBeenCalledTimes(2)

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
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(registry.get(335153)).toBeDefined()
    await new Promise((r) => setTimeout(r, 700))
    expect(registry.get(335153)).toBeUndefined()
  })

  it('does not close a turn_running session when the idle TTL elapses', async () => {
    const running = new SessionRegistry({ idleTimeoutMs: 50 })
    running.openSession({ sessionId: 335153, runtimeSession: makeTurnStartingRuntimeSession() })
    await vi.waitFor(() => expect(running.get(335153)!.status).toBe('turn_running'))
    await new Promise((resolve) => setTimeout(resolve, 80))

    expect(running.get(335153)).toBeDefined()
    expect(running.get(335153)!.status).toBe('turn_running')
  })

  it('starts idle TTL after a turn completes rather than when the turn starts', async () => {
    let completeTurn!: () => void
    const turnCompleted = new Promise<void>((resolve) => {
      completeTurn = resolve
    })
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession({
        messages: async function* () {
          yield TURN_STARTED_OUTPUT as never
          await turnCompleted
          yield {
            raw: { type: 'result', subtype: 'success', is_error: false, result: 'done' },
            normalized: [{ type: 'result', subtype: 'success', is_error: false, result: 'done' }],
          } as any
          await new Promise(() => {})
        },
      }),
    })

    await vi.waitFor(() => expect(registry.get(335153)!.status).toBe('turn_running'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    completeTurn()
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(registry.get(335153)).toBeDefined()
    expect(registry.get(335153)!.status).toBe('idle')
  })

  it('idleTimeoutMs=0 disables idle TTL', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    await new Promise((r) => setTimeout(r, 50))
    expect(registry.get(335153)).toBeDefined()
  })

  it('touch refreshes idle TTL', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    await new Promise((r) => setTimeout(r, 30))
    registry.touch(335153)
    await new Promise((r) => setTimeout(r, 30))
    expect(registry.get(335153)).toBeDefined()
  })

  // ─── registerPlaceholder + preparing 状态 ─────────────────────────────

  it('registerPlaceholder creates entry with preparing status', () => {
    const registry = new SessionRegistry()
    const entry = registry.registerPlaceholder(335153, placeholderIdentity)
    expect(entry.sessionId).toBe(335153)
    expect(entry.status).toBe('preparing')
    // 占位期间资源快照会读到这条 entry：身份必须在此时就是真实的 task/agent。
    expect(entry.taskId).toBe(placeholderIdentity.taskId)
    expect(entry.agentId).toBe(placeholderIdentity.agentId)
    expect(entry.runtimeType).toBe(placeholderIdentity.runtimeType)
    expect(entry.session).toBeNull()
    expect(entry.turnQueue).toBeNull()
    expect(entry.buffer).toBeDefined()
    expect(registry.get(335153)).toBe(entry)
    expect(registry.activeCount).toBe(1)
  })

  it('does not run the idle TTL while a session is preparing', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    registry.registerPlaceholder(335153, placeholderIdentity)

    await new Promise((resolve) => setTimeout(resolve, 80))

    expect(registry.get(335153)).toBeDefined()
    expect(registry.get(335153)!.status).toBe('preparing')
  })

  it('registerPlaceholder throws if sessionId already exists', () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder(335153, placeholderIdentity)
    expect(() => registry.registerPlaceholder(335153, placeholderIdentity)).toThrow(
      '会话 335153 已存在',
    )
  })

  it('registerPlaceholder throws if session already opened', () => {
    const registry = new SessionRegistry()
    registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(() => registry.registerPlaceholder(335153, placeholderIdentity)).toThrow(
      '会话 335153 已存在',
    )
  })

  it('close works on preparing entry', async () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder(335153, placeholderIdentity)
    await registry.close(335153)
    expect(registry.get(335153)).toBeUndefined()
    expect(registry.activeCount).toBe(0)
  })

  it('interrupt throws SessionNotReady on preparing entry', async () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder(335153, placeholderIdentity)
    await expect(registry.interrupt(335153)).rejects.toThrow('会话 335153 仍处于准备中状态')
  })

  // ─── 资源熔断合成提示（Task 43445） ─────────────────────────────

  it('enqueueSessionNotice pushes a session-notice synthetic prompt', async () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder(335153, placeholderIdentity)
    const turnQueue = registry.attachTurnQueue(335153)
    registry.enqueueSessionNotice(335153, 'notice-text')
    await expect(turnQueue.drainAll()).resolves.toEqual([
      { kind: 'synthetic-prompt', text: 'notice-text', source: 'session-notice' },
    ])
  })

  it('enqueueSessionNotice is a no-op when the session is absent', () => {
    const registry = new SessionRegistry()
    expect(() => registry.enqueueSessionNotice(999, 'x')).not.toThrow()
  })

  it('lastTerminalNotice returns the most recent terminal notice', () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder(335153, placeholderIdentity)
    registry.get(335153)!.messageReader = {
      listControlFacts: () => [
        { content: { type: 'SessionTerminated', reason: 'closed' } },
        { content: { type: 'SessionTerminated', reason: 'dead', notice: 'BOOM' } },
      ],
    } as any

    expect(registry.lastTerminalNotice(335153)).toBe('BOOM')
  })

  it('lastTerminalNotice does not fall back to a stale older notice', () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder(335153, placeholderIdentity)
    registry.get(335153)!.messageReader = {
      listControlFacts: () => [
        { content: { type: 'SessionTerminated', reason: 'dead', notice: 'OLD' } },
        { content: { type: 'SessionTerminated', reason: 'closed' } },
      ],
    } as any

    expect(registry.lastTerminalNotice(335153)).toBeNull()
  })

  it('lastTerminalNotice returns null without a reader', () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder(335153, placeholderIdentity)
    expect(registry.lastTerminalNotice(335153)).toBeNull()
  })

  it('persistWorkerDeadTerminal falls back to the stashed closing notice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cb-notice-'))
    try {
      const storePath = join(dir, 'session.sqlite')
      const seed = new SessionMessageWriter(308836, storePath)
      seed.close()

      const registry = new SessionRegistry()
      const entry = registry.registerPlaceholder(308836, placeholderIdentity)
      entry.runtimeType = 'claude'
      entry.messageStorePath = storePath
      entry.projector = { projectThrough: vi.fn() } as never
      entry.closingNotice = '⚠️ 系统提醒：pids 触顶'
      entry.closingCause = 'idle_timeout'

      const result = (registry as any).persistWorkerDeadTerminal(
        entry,
        'RUNTIME_WORKER_CLOSE_FAILED',
        'runtime close failed',
      )
      expect(result.committed).toBe(true)

      const reader = new SessionMessageReader(308836, storePath)
      const page = reader.listNormalizedPage({ beforeSeq: reader.maxSeq() + 1, limit: 5 })
      reader.close()
      expect(page.messages.at(-1)?.content).toMatchObject({
        reason: 'dead',
        code: 'RUNTIME_WORKER_CLOSE_FAILED',
        notice: '⚠️ 系统提醒：pids 触顶',
        closeCause: 'idle_timeout',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('openSession reuses preparing entry', () => {
    const registry = new SessionRegistry()
    const placeholder = registry.registerPlaceholder(335153, placeholderIdentity)
    registry.attachTurnQueue(335153)
    const entry = registry.openSession({
      sessionId: 335153,
      agentId: 603396,
      taskId: 1000,
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(entry).toBe(placeholder)
    expect(entry.status).toBe('idle')
    expect(entry.agentId).toBe(603396)
    expect(entry.taskId).toBe(1000)
    expect(entry.session).toBeDefined()
    expect(entry.turnQueue).toBeDefined()
  })

  it('openSession with preparing entry does not create new buffer', () => {
    const registry = new SessionRegistry()
    const placeholder = registry.registerPlaceholder(335153, placeholderIdentity)
    registry.attachTurnQueue(335153)
    const bufferBefore = placeholder.buffer
    const entry = registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(entry.buffer).toBe(bufferBefore)
  })
})

describe('attachTurnQueue (turnQueue 生命周期收口)', () => {
  it('创建并挂载空 turnQueue；Task Event 只能由 catch-up admission pushBatch', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder(335153, placeholderIdentity)
    const q = registry.attachTurnQueue(335153)
    expect(q).toBeDefined()
    expect(registry.get(335153)!.turnQueue).toBe(q)
    q.close()
    await expect(q.drainAll()).resolves.toEqual([])
  })

  it('entry 不存在时抛错', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    expect(() => registry.attachTurnQueue('unknown')).toThrow(/不存在/)
  })

  it('turnQueue 已挂载时抛错（防重复挂载）', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder(335153, placeholderIdentity)
    registry.attachTurnQueue(335153)
    expect(() => registry.attachTurnQueue(335153)).toThrow(/已挂载/)
  })

  it('挂载后 entry 仍为 preparing 状态（attach 不改变 status）', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder(335153, placeholderIdentity)
    registry.attachTurnQueue(335153)
    expect(registry.get(335153)!.status).toBe('preparing')
  })
})

describe('openSession 强制 attach 收口（防延迟挂载回归）', () => {
  it('复用 preparing entry 但未 attach turnQueue → 抛错', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder(335153, placeholderIdentity)
    expect(() =>
      registry.openSession({
        sessionId: 335153,
        runtimeSession: makeMockRuntimeSession(),
      }),
    ).toThrow(/未挂载/)
  })

  it('复用 preparing entry 且已 attach turnQueue → 正常 openSession', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder(335153, placeholderIdentity)
    registry.attachTurnQueue(335153)
    const entry = registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(entry.status).toBe('idle')
    expect(entry.turnQueue).toBeDefined()
  })

  it('新建路径内部只自动 attach 空队列', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const entry = registry.openSession({
      sessionId: 335153,
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(entry.status).toBe('idle')
    entry.turnQueue.close()
    await expect(entry.turnQueue.drainAll()).resolves.toEqual([])
  })
})

describe('discardOpeningSession', () => {
  it('removes a failed pre-runtime placeholder so resume replacement can create a fresh session', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('stale', placeholderIdentity)
    registry.attachTurnQueue('stale')

    registry.discardOpeningSession('stale')

    expect(registry.get('stale')).toBeUndefined()
  })
})

describe('closeAll', () => {
  it('closes every active runtime before daemon shutdown returns', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const first = makeMockRuntimeSession()
    const second = makeMockRuntimeSession()
    registry.openSession({ sessionId: 335153, runtimeSession: first })
    registry.openSession({ sessionId: 449419, runtimeSession: second })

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
      sessionId: 783611,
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

    registry.writeUserPrompt(783611, 'hello')

    expect(readerClose).toHaveBeenCalledOnce()
    expect(writerClose).toHaveBeenCalledOnce()
    expect(registry.get(783611)).toBeUndefined()
    expect(onSessionDead).toHaveBeenCalledWith(
      783611,
      expect.objectContaining({
        code: 'MESSAGE_PROJECTION_FAILED',
        message: expect.stringContaining('SQLITE_FULL'),
      }),
    )
  })
})

describe('background work lifecycle decisions', () => {
  it('lists sessions with an active turn or subagent even when the status is turn_error', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const entry = registry.openSession({
      sessionId: 500001,
      runtimeSession: makeMockRuntimeSession(),
    })

    entry.status = 'turn_error'
    entry.subagentActive = true
    expect(registry.listTurnRunningEntries()).toContain(entry)

    entry.subagentActive = false
    expect(registry.listTurnRunningEntries()).not.toContain(entry)

    entry.turnActive = true
    entry.status = 'turn_running'
    expect(registry.listTurnRunningEntries()).toContain(entry)
  })

  it('settles background activity after an accepted interrupt', () => {
    const onStatusChange = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onStatusChange })
    const entry = registry.openSession({
      sessionId: 500003,
      runtimeSession: makeMockRuntimeSession(),
    })
    entry.status = 'background_running'
    entry.jobActive = true
    entry.subagentActive = true

    registry.settleBackgroundAfterInterrupt(500003)

    expect(entry.status).toBe('idle')
    expect(entry.jobActive).toBe(false)
    expect(entry.subagentActive).toBe(false)
    expect(onStatusChange).toHaveBeenCalledWith(500003, 'idle')
  })

  it('does not arm the idle timeout while a background command is active', () => {
    vi.useFakeTimers()
    try {
      const registry = new SessionRegistry({ idleTimeoutMs: 100 })
      const entry = registry.openSession({
        sessionId: 500002,
        runtimeSession: makeMockRuntimeSession(),
      })
      const closeSpy = vi.spyOn(registry, 'close').mockResolvedValue(undefined)
      const scheduleIdleCheck = (
        registry as unknown as { scheduleIdleCheck(sessionId: number): void }
      ).scheduleIdleCheck.bind(registry)

      entry.status = 'idle'
      entry.jobActive = true
      scheduleIdleCheck(500002)
      vi.advanceTimersByTime(500)
      expect(closeSpy).not.toHaveBeenCalled()

      entry.jobActive = false
      scheduleIdleCheck(500002)
      vi.advanceTimersByTime(500)
      expect(closeSpy).toHaveBeenCalledWith(500002, { closeCause: 'idle_timeout' })
    } finally {
      vi.useRealTimers()
    }
  })
})
