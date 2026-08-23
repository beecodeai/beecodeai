/**
 * KimiCodeRuntimeSession 单元测试（mock harness/session）
 *
 * 验证 TurnOrientedSession 基于 prompt() push 模型 + session.steer() 注入。
 */

import { describe, expect, it, vi } from 'vitest'
import {
  KimiCodeRuntimeSession,
  type KimiSessionInit,
} from '../../../src/runtime/kimicode/KimiCodeRuntimeSession'

/** 简易 EventEmitter（模拟 Kimi SDK onEvent） */
interface MockEmitter {
  listeners: Array<(e: unknown) => void>
  onEvent(fn: (e: unknown) => void): () => void
  emit(e: unknown): void
}

function createEmitter(): MockEmitter {
  const listeners: Array<(e: unknown) => void> = []
  return {
    listeners,
    onEvent(fn) {
      listeners.push(fn)
      return () => {
        const idx = listeners.indexOf(fn)
        if (idx >= 0) listeners.splice(idx, 1)
      }
    },
    emit(e) {
      for (const fn of listeners) fn(e)
    },
  }
}

/** 创建最小化的 mock KimiSession */
function createMockSession(emitter: MockEmitter, overrides?: Record<string, unknown>) {
  return {
    id: 586338,
    onEvent: (fn: (e: unknown) => void) => emitter.onEvent(fn),
    setApprovalHandler: vi.fn(),
    prompt: vi.fn().mockResolvedValue(undefined),
    steer: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    getUsage: vi.fn().mockResolvedValue({ total: { inputTokens: 10, outputTokens: 20 } }),
    close: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

// ─── tests ────────────────────────────────────────────────────────────

describe('KimiCodeRuntimeSession', () => {
  // ── 基本创建 ──────────────────────────────────────────────────────

  it('creates successfully', () => {
    const emitter = createEmitter()
    const init: KimiSessionInit = {
      sessionId: 586338,
      harness: { close: vi.fn() },
      session: createMockSession(emitter),
    }

    const session = new KimiCodeRuntimeSession(init)
    expect(session.sessionId).toBe(586338)
  })

  // ── prompt() 语义 ─────────────────────────────────────────────────

  // ── systemPrompt 注入 ────────────────────────────────────────────

  it('有 systemPrompt 时首次 prompt() → 注入 <system>XML</system> 到用户消息', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({ type: 'turn.ended' })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
      systemPrompt: '测试系统提示词',
    })

    const result = await session.prompt({ text: '用户消息' })

    expect(result).toEqual({ disposition: 'started-turn' })
    expect(ks.prompt).toHaveBeenCalledWith('<system>\n测试系统提示词\n</system>\n\n用户消息')
  })

  it('第二次 prompt() → 不注入系统提示词（turn.ended 后重新起 turn）', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({ type: 'turn.ended' })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
      systemPrompt: '测试系统提示词',
    })

    // 第一次：注入
    await session.prompt({ text: '第一条' })
    // turn.ended 后 markTurnEnded → idle
    // 等待事件泵处理 turn.ended → status 归 idle
    await new Promise((r) => setTimeout(r, 50))

    // 第二次：不应注入
    await session.prompt({ text: '第二条' })

    expect(ks.prompt).toHaveBeenCalledTimes(2)
    expect(ks.prompt).toHaveBeenNthCalledWith(1, '<system>\n测试系统提示词\n</system>\n\n第一条')
    expect(ks.prompt).toHaveBeenNthCalledWith(2, '第二条')
  })

  it('无 systemPrompt 时不注入', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({ type: 'turn.ended' })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
      // 不传 systemPrompt
    })

    await session.prompt({ text: '用户消息' })

    expect(ks.prompt).toHaveBeenCalledWith('用户消息')
  })

  it('idle 时 prompt() → 调 session.prompt()，返回 started-turn', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter)
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    const result = await session.prompt({ text: 'hello' })
    expect(result).toEqual({ disposition: 'started-turn' })
    expect(ks.prompt).toHaveBeenCalledWith('hello')
    expect(ks.steer).not.toHaveBeenCalled()
  })

  it('turn-running 时 prompt() → 调 session.steer()，返回 steered-turn', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter)
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    // 首次: idle → started-turn
    await session.prompt({ text: 'first' })
    // 第二次: turn-running → steered-turn
    const result = await session.prompt({ text: 'continue' })
    expect(result).toEqual({ disposition: 'steered-turn' })
    expect(ks.steer).toHaveBeenCalledWith('continue')
    // prompt() 总共只调了一次（第一次）
    expect(ks.prompt).toHaveBeenCalledTimes(1)
  })

  it('session.steer() 抛异常 → 返回 failed', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      steer: vi.fn().mockRejectedValue(new Error('steer failed')),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    // 先 start turn
    await session.prompt({ text: 'first' })
    // 第二次: steer 抛异常 → failed
    const result = await session.prompt({ text: 'continue' })
    expect(result).toEqual({
      disposition: 'failed',
      reason: 'steer failed',
    })
  })

  it('closing 状态 prompt() → dropped', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter)
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    // Go to closing via close
    const closePromise = session.close()
    // prompt during closing
    const result = await session.prompt({ text: 'late' })
    expect(result).toEqual({
      disposition: 'dropped',
      reason: 'session-closing',
    })
    await closePromise
  })

  // ── messages() + event pump ────────────────────────────────────────

  it('L1 fixture: aggregates native thinking and text deltas once before the terminal', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({ type: 'thinking.delta', delta: 'plan ', turnId: 41 })
        emitter.emit({ type: 'thinking.delta', delta: 'carefully', turnId: 41 })
        emitter.emit({ type: 'assistant.delta', delta: 'done ', turnId: 41 })
        emitter.emit({ type: 'assistant.delta', delta: 'now', turnId: 41 })
        emitter.emit({ type: 'turn.ended' })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })
    const outputs: Array<Record<string, unknown>> = []
    const consumer = (async () => {
      for await (const output of session.messages()) outputs.push(output)
    })()

    await session.prompt({ text: 'finish the task' })
    await vi.waitFor(() => expect(outputs).toHaveLength(5))
    await session.close()
    await consumer

    expect(outputs.slice(0, 4)).toEqual([
      {
        raw: { type: 'thinking.delta', delta: 'plan ', turnId: 41 },
        normalized: [],
        rawContentType: 'delta_chunk',
      },
      {
        raw: { type: 'thinking.delta', delta: 'carefully', turnId: 41 },
        normalized: [],
        rawContentType: 'delta_chunk',
      },
      {
        raw: { type: 'assistant.delta', delta: 'done ', turnId: 41 },
        normalized: [],
        rawContentType: 'delta_chunk',
      },
      {
        raw: { type: 'assistant.delta', delta: 'now', turnId: 41 },
        normalized: [],
        rawContentType: 'delta_chunk',
      },
    ])
    expect(outputs[4]).toEqual({
      raw: {
        type: 'aggregated_text',
        text: 'done now',
        thinking: 'plan carefully',
        turnReason: 'completed',
        turnId: 41,
        chunkCount: { text: 2, thinking: 2 },
      },
      normalized: [
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: 'plan carefully', signature: '' }],
          },
          parent_tool_use_id: null,
        },
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'done now' }] },
          parent_tool_use_id: null,
        },
        expect.objectContaining({ type: 'result', subtype: 'success', is_error: false }),
      ],
      rawContentType: 'aggregated_text',
    })
  })

  it('messages() yields tool events for a full turn', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        // Simulate tool call + turn end
        emitter.emit({ type: 'tool.call.started', toolCallId: 'tc1', name: 'Write', args: {} })
        emitter.emit({ type: 'tool.result', toolCallId: 'tc1', output: 'ok' })
        emitter.emit({ type: 'turn.ended' })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    const messages: Array<Record<string, unknown>> = []
    const consumer = (async () => {
      for await (const output of session.messages()) {
        const msg = output.normalized[0] // v4.3 unwrap {
        if (msg) messages.push(msg as unknown as Record<string, unknown>)
      }
    })()

    // 先 prompt 启动 turn，触发 event pump
    await session.prompt({ text: 'write a test' })

    // 等待 consumer 处理完所有事件
    await new Promise((r) => setTimeout(r, 100))
    await session.close()
    await consumer

    expect(messages.length).toBeGreaterThan(0)

    // tool_use → wrapper as assistant message
    const hasToolUse = messages.some((m) => {
      if (m.type !== 'assistant') return false
      const content = (m.message as Record<string, unknown>)?.content as
        | Array<Record<string, unknown>>
        | undefined
      return content?.some((c) => c.type === 'tool_use') ?? false
    })
    expect(hasToolUse).toBe(true)

    // tool_result → wrapper as user message
    const hasToolResult = messages.some((m) => {
      if (m.type !== 'user') return false
      const content = (m.message as Record<string, unknown>)?.content as
        | Array<Record<string, unknown>>
        | undefined
      return content?.some((c) => c.type === 'tool_result') ?? false
    })
    expect(hasToolResult).toBe(true)

    // result message
    expect(messages.some((m) => m.type === 'result')).toBe(true)
  })

  it('turn.ended 不结束 messages() 流——后续 turn 事件继续产出', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({ type: 'turn.ended' })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    const messages: Array<Record<string, unknown>> = []
    const consumer = (async () => {
      for await (const output of session.messages()) {
        const msg = output.normalized[0] // v4.3 unwrap {
        if (msg) messages.push(msg as unknown as Record<string, unknown>)
      }
    })()

    // 第一个 turn
    await session.prompt({ text: 'first' })
    await new Promise((r) => setTimeout(r, 50))

    // 此时 messages 应该收到了 result（turn completed）
    const resultCount1 = messages.filter((m) => m.type === 'result').length
    expect(resultCount1).toBe(1)

    // 第二个 turn（steer，因为基类状态可能还在 turn-running）
    ks.prompt.mockImplementation(async () => {
      emitter.emit({ type: 'turn.ended' })
    })
    // 先 close 让状态归 idle... wait, turn.ended 会触发 markTurnEnded → 状态变 idle
    // 再 prompt 第二个 turn
    await new Promise((r) => setTimeout(r, 50))
    await session.prompt({ text: 'second' })
    await new Promise((r) => setTimeout(r, 100))

    // 此时应该有 2 个 result（两个 turn 都完成了）
    const resultCount2 = messages.filter((m) => m.type === 'result').length
    expect(resultCount2).toBe(2)

    await session.close()
    await consumer
  })

  it('steer 后同一订阅继续接收 delta/tool/result，并在最终 turn.ended flush', async () => {
    const emitter = createEmitter()
    let steerEmitted = false
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({ type: 'assistant.delta', delta: 'Thinking...' })
      }),
      steer: vi.fn().mockImplementation(async () => {
        steerEmitted = true
        // 模拟 steer 内容被 SDK flush 后产生更多事件
        emitter.emit({ type: 'assistant.delta', delta: ' after steer' })
        emitter.emit({ type: 'tool.call.started', toolCallId: 'tc1', name: 'Run', args: {} })
        emitter.emit({ type: 'tool.result', toolCallId: 'tc1', output: 'done' })
        emitter.emit({ type: 'turn.ended' })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    const messages: Array<Record<string, unknown>> = []
    const consumer = (async () => {
      for await (const output of session.messages()) {
        const msg = output.normalized[0] // v4.3 unwrap {
        if (msg) messages.push(msg as unknown as Record<string, unknown>)
      }
    })()

    // 首次 prompt 启动 turn，emit pending delta
    await session.prompt({ text: 'first' })
    await new Promise((r) => setTimeout(r, 50))

    // steer 注入（模拟 turn-running 时新输入）
    await session.prompt({ text: 'continue' })
    await new Promise((r) => setTimeout(r, 100))

    // steer 应该在 turn-running 时被调用
    expect(steerEmitted).toBe(true)
    expect(ks.steer).toHaveBeenCalled()

    // Verify all events emitted via messages()
    const hasToolUse = messages.some((m) => {
      if (!m?.type || m.type !== 'assistant') return false
      const content = (m.message as Record<string, unknown>)?.content as
        | Array<Record<string, unknown>>
        | undefined
      return content?.some((c) => c.type === 'tool_use') ?? false
    })
    expect(hasToolUse).toBe(true)

    const hasToolResult = messages.some((m) => {
      if (m.type !== 'user') return false
      const content = (m.message as Record<string, unknown>)?.content as
        | Array<Record<string, unknown>>
        | undefined
      return content?.some((c) => c.type === 'tool_result') ?? false
    })
    expect(hasToolResult).toBe(true)
    // 应该有 text 消息（delta flush 后的 content，wrapped as assistant）
    const hasText = messages.some((m) => {
      if (m.type !== 'assistant') return false
      const content = (m.message as Record<string, unknown>)?.content as
        | Array<Record<string, unknown>>
        | undefined
      return content?.some((c) => c.type === 'text') ?? false
    })
    expect(hasText).toBe(true)

    await session.close()
    await consumer
  })

  // ── 错误处理 ──────────────────────────────────────────────────────

  it('error 事件产出 error result + messages() 结束', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({ type: 'error', message: 'SDK crash' })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    const messages: Array<Record<string, unknown>> = []
    let deathErr: unknown = null
    const consumer = (async () => {
      try {
        for await (const output of session.messages()) {
          const msg = output.normalized[0] // v4.3 unwrap
          if (msg) messages.push(msg as unknown as Record<string, unknown>)
        }
      } catch (err) {
        deathErr = err
      }
    })()

    // prompt 触发错误 → event pump markDead → messages() 抛 deathError
    await session.prompt({ text: 'test' })
    await consumer

    // error 应该被产出（type='result', is_error=true）
    const errorMsgs = messages.filter((m) => m.type === 'result' && m.is_error === true)
    expect(errorMsgs.length).toBeGreaterThan(0)
    // deathError 应该是真实错误文案
    expect(deathErr).toBe('SDK crash')
  })

  it('turn.step.interrupted with error → error result + dead', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({
          type: 'turn.step.interrupted',
          error: { message: '402 membership benefits' },
        })
        emitter.emit({ type: 'turn.ended' })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    const messages: Array<Record<string, unknown>> = []
    let deathErr: unknown = null
    const consumer = (async () => {
      try {
        for await (const output of session.messages()) {
          const msg = output.normalized[0] // v4.3 unwrap
          if (msg) messages.push(msg as unknown as Record<string, unknown>)
        }
      } catch (err) {
        deathErr = err
      }
    })()

    // prompt 触发 SDK 错误 → event pump markDead → messages() 抛 deathError
    await session.prompt({ text: 'test' })
    await consumer

    // 应该在 messages() 中产出 error result（type='result', is_error=true）
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'result',
        is_error: true,
      }),
    )
    // deathError 应该是真实错误文案
    expect(deathErr).toBe('402 membership benefits')
  })

  // ── turn.ended reason 分支 ──────────────────────────────────────────

  it('turn.step.interrupted → turn.ended reason=cancelled：不产出 success', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({ type: 'turn.step.interrupted' })
        emitter.emit({ type: 'turn.ended', reason: 'cancelled' })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    const messages: Array<Record<string, unknown>> = []
    const consumer = (async () => {
      for await (const output of session.messages()) {
        const msg = output.normalized[0] // v4.3 unwrap {
        if (msg) messages.push(msg as unknown as Record<string, unknown>)
      }
    })()

    await session.prompt({ text: 'test' })

    // cancelled 后 markTurnEnded 不会 close queue，手动 close 让 consumer 结束
    await new Promise((r) => setTimeout(r, 100))
    await session.close()
    await consumer

    // 不应有 "Turn completed" success（只有 interrupted with terminal_reason）
    const successMsgs = messages.filter(
      (m) => m?.type === 'result' && m.subtype === 'success' && m.result === 'Turn completed',
    )
    expect(successMsgs.length).toBe(0)

    // 应有 interrupted（由 turn.step.interrupted push）
    const interruptedMsgs = messages.filter(
      (m) =>
        m.type === 'result' && m.is_error === false && m.terminal_reason === 'aborted_streaming',
    )
    expect(interruptedMsgs.length).toBe(1)
  })

  it('turn.ended reason=failed → error result，不先产出 success', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({
          type: 'turn.ended',
          reason: 'failed',
          error: { message: 'boom' },
        })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    const messages: Array<Record<string, unknown>> = []
    let deathErr: unknown = null
    const consumer = (async () => {
      try {
        for await (const output of session.messages()) {
          const msg = output.normalized[0] // v4.3 unwrap
          if (msg) messages.push(msg as unknown as Record<string, unknown>)
        }
      } catch (err) {
        deathErr = err
      }
    })()

    await session.prompt({ text: 'test' })
    await consumer // markDead → closeQueue → messages() 抛 deathError

    // 不应有 "Turn completed" success
    const successMsgs = messages.filter(
      (m) => m?.type === 'result' && m.subtype === 'success' && m.result === 'Turn completed',
    )
    expect(successMsgs.length).toBe(0)

    // 应有 error result
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'result',
        is_error: true,
      }),
    )
    // deathError 应该是真实错误文案
    expect(deathErr).toBe('boom')
  })

  it('turn.step.interrupted 后、turn.ended 前，prompt() 命中 steer（不误调 session.prompt()）', async () => {
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({ type: 'turn.step.interrupted' })
        // 注意：先不 emit turn.ended，模拟 interrupted 后 turn 仍 active
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: ks,
    })

    // 首次 prompt 启动 turn
    await session.prompt({ text: 'first' })

    // 短暂等待 event pump 处理 interrupted
    await new Promise((r) => setTimeout(r, 50))

    // 此时 turn 仍 running（turn.ended 未 emit），再次 prompt 应走 steer
    const result = await session.prompt({ text: 'second' })
    expect(result).toEqual({ disposition: 'steered-turn' })
    expect(ks.steer).toHaveBeenCalledWith('second')
    // prompt() 只调了一次（首次）
    expect(ks.prompt).toHaveBeenCalledTimes(1)
  })

  // ── interrupt / close ──────────────────────────────────────────────

  it('interrupt() calls session.cancel()', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    const emitter = createEmitter()
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: vi.fn() },
      session: createMockSession(emitter, { cancel }),
    })

    // Start a turn first (so status is turn-running)
    emitter.emit({ type: 'assistant.delta', delta: '...' })
    await session.prompt({ text: 'test' })
    await session.interrupt()

    expect(cancel).toHaveBeenCalled()
  })

  it('close() calls session.close() and harness.close()', async () => {
    const sessionClose = vi.fn().mockResolvedValue(undefined)
    const harnessClose = vi.fn().mockResolvedValue(undefined)
    const emitter = createEmitter()
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: harnessClose },
      session: createMockSession(emitter, { close: sessionClose }),
    })

    await session.close()

    expect(sessionClose).toHaveBeenCalled()
    expect(harnessClose).toHaveBeenCalled()
  })

  it('close() is idempotent', async () => {
    const sessionClose = vi.fn().mockResolvedValue(undefined)
    const harnessClose = vi.fn().mockResolvedValue(undefined)
    const emitter = createEmitter()
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: harnessClose },
      session: createMockSession(emitter, { close: sessionClose }),
    })

    await session.close()
    const callCount = sessionClose.mock.calls.length
    await session.close()

    // 第二次 close 不应再调 session.close()
    expect(sessionClose).toHaveBeenCalledTimes(callCount)
  })

  it('failed turn: session.close() and harness.close() called via doClose', async () => {
    const sessionClose = vi.fn().mockResolvedValue(undefined)
    const harnessClose = vi.fn().mockResolvedValue(undefined)
    const emitter = createEmitter()
    const ks = createMockSession(emitter, {
      close: sessionClose,
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({
          type: 'turn.ended',
          reason: 'failed',
          error: { message: '402 quota exceeded' },
        })
      }),
    })
    const session = new KimiCodeRuntimeSession({
      sessionId: 335153,
      harness: { close: harnessClose },
      session: ks,
    })

    const messages: Array<Record<string, unknown>> = []
    let deathErr: unknown = null
    const consumer = (async () => {
      try {
        for await (const output of session.messages()) {
          const msg = output.normalized[0] // v4.3 unwrap
          if (msg) messages.push(msg as unknown as Record<string, unknown>)
        }
      } catch (err) {
        deathErr = err
      }
    })()

    await session.prompt({ text: 'test' })
    await consumer

    // deathError should be the real error message
    expect(deathErr).toBe('402 quota exceeded')

    // session.close() and harness.close() should have been called (via doClose)
    expect(sessionClose).toHaveBeenCalled()
    expect(harnessClose).toHaveBeenCalled()
  })

  // ── getContextUsage ────────────────────────────────────────────────

  describe('getContextUsage', () => {
    it('映射 getStatus() 返回 basic 级别 envelope', async () => {
      const getStatus = vi.fn().mockResolvedValue({
        contextTokens: 1000,
        maxContextTokens: 32000,
        contextUsage: 0.03125,
        model: 'kimi-k2',
      })
      const emitter = createEmitter()
      const session = new KimiCodeRuntimeSession({
        sessionId: 335153,
        harness: { close: vi.fn() },
        session: createMockSession(emitter, { getStatus }),
      })

      const result = await session.getContextUsage()

      expect(result).toEqual({
        status: 'available',
        level: 'basic',
        usage: {
          totalTokens: 1000,
          maxTokens: 32000,
          rawMaxTokens: 32000,
          percentage: 3.125,
          model: 'kimi-k2',
          source: 'kimicode.getStatus',
        },
      })
    })

    it('getStatus 返回空值 → unavailable', async () => {
      const getStatus = vi.fn().mockResolvedValue(null)
      const emitter = createEmitter()
      const session = new KimiCodeRuntimeSession({
        sessionId: 335153,
        harness: { close: vi.fn() },
        session: createMockSession(emitter, { getStatus }),
      })

      const result = await session.getContextUsage()

      expect(result).toEqual({
        status: 'unavailable',
        reason: 'no_data',
        message: '无法获取 Kimi Code 上下文窗口状态。',
      })
    })

    it('getStatus 抛错 → unavailable', async () => {
      const getStatus = vi.fn().mockRejectedValue(new Error('connection lost'))
      const emitter = createEmitter()
      const session = new KimiCodeRuntimeSession({
        sessionId: 335153,
        harness: { close: vi.fn() },
        session: createMockSession(emitter, { getStatus }),
      })

      const result = await session.getContextUsage()

      expect(result).toEqual({
        status: 'unavailable',
        reason: 'no_data',
        message: 'Kimi Code SDK getStatus() 调用失败。',
      })
    })
  })
})
