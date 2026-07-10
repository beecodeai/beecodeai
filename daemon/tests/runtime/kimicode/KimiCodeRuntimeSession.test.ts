/**
 * KimiCodeRuntimeSession 单元测试（mock harness/session）
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import {
  KimiCodeRuntimeSession,
  type KimiSessionInit,
} from '../../../src/runtime/kimicode/KimiCodeRuntimeSession'

/** 创建 SDKUserMessage（纯文本 prompt） */
function userText(text: string): SDKUserMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
    parent_tool_use_id: null,
  } as unknown as SDKUserMessage
}

/** 简易 EventEmitter */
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

// ─── tests ────────────────────────────────────────────────────────────

describe('KimiCodeRuntimeSession', () => {
  it('creates successfully', () => {
    const emitter = createEmitter()
    const init: KimiSessionInit = {
      sessionId: 'test-session-1',
      harness: { close: vi.fn() },
      session: {
        id: 'test-session-1',
        onEvent: (fn) => emitter.onEvent(fn as (e: unknown) => void),
        setApprovalHandler: vi.fn(),
        prompt: vi.fn().mockResolvedValue(undefined),
        cancel: vi.fn().mockResolvedValue(undefined),
        getUsage: vi.fn().mockResolvedValue({ total: { input_tokens: 10, output_tokens: 20 } }),
        close: vi.fn().mockResolvedValue(undefined),
      },
      input: (async function* () {
        yield userText('hello')
      })(),
      model: 'test-model',
    }

    const session = new KimiCodeRuntimeSession(init)
    expect(session.sessionId).toBe('test-session-1')
    expect(session.status).toBe('idle')
  })

  it('messages() yields events for a full turn', { timeout: 30000 }, async () => {
    const emitter = createEmitter()

    // 创建一个带 resolve 的 prompt mock
    let promptResolve!: () => void
    const promptCalled = new Promise<void>((r) => {
      promptResolve = r
    })

    const ks = {
      id: 's1',
      onEvent: (fn: (e: unknown) => void) => emitter.onEvent(fn),
      setApprovalHandler: vi.fn(),
      prompt: vi.fn().mockImplementation(() => {
        promptResolve()
        return Promise.resolve()
      }),
      cancel: vi.fn().mockResolvedValue(undefined),
      getUsage: vi.fn().mockResolvedValue({ total: { input_tokens: 5, output_tokens: 15 } }),
      close: vi.fn().mockResolvedValue(undefined),
    }

    // input 只 yield 一次
    const input = (async function* () {
      yield userText('write a test')
    })()

    const session = new KimiCodeRuntimeSession({
      sessionId: 's1',
      harness: { close: vi.fn() },
      session: ks,
      input,
      model: 'm1',
    })

    const messages: unknown[] = []
    const consumer = (async () => {
      for await (const msg of session.messages()) {
        messages.push(msg)
      }
    })()

    // 等待 prompt 被调用
    await promptCalled

    // 然后发出事件（使用 protocol 实际字段名）
    emitter.emit({ type: 'tool.call.started', toolCallId: 'tc1', name: 'Write', args: {} })
    emitter.emit({ type: 'tool.result', toolCallId: 'tc1', output: 'ok' })
    emitter.emit({ type: 'turn.ended' })

    // consumer 应该完成
    await consumer

    expect(messages.length).toBeGreaterThan(0)
  })

  it('turn.step.interrupted with SDK error returns an error result', async () => {
    const emitter = createEmitter()
    const ks = {
      id: 's1',
      onEvent: (fn: (e: unknown) => void) => emitter.onEvent(fn),
      setApprovalHandler: vi.fn(),
      prompt: vi.fn().mockImplementation(async () => {
        emitter.emit({
          type: 'turn.step.interrupted',
          error: { message: '402 membership benefits' },
        })
        emitter.emit({ type: 'turn.ended' })
      }),
      cancel: vi.fn().mockResolvedValue(undefined),
      getUsage: vi.fn().mockResolvedValue({ total: {} }),
      close: vi.fn().mockResolvedValue(undefined),
    }

    const session = new KimiCodeRuntimeSession({
      sessionId: 's1',
      harness: { close: vi.fn() },
      session: ks,
      input: (async function* () {
        yield userText('hello')
      })(),
      model: 'm1',
    })

    const messages: unknown[] = []
    for await (const msg of session.messages()) {
      messages.push(msg)
    }

    expect(messages).toContainEqual(
      expect.objectContaining({
        type: 'result',
        subtype: 'error_during_execution',
        result: '402 membership benefits',
        is_error: true,
      }),
    )
  })

  it('interrupt() calls session.cancel()', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    const session = new KimiCodeRuntimeSession({
      sessionId: 's1',
      harness: { close: vi.fn() },
      session: {
        id: 's1',
        onEvent: () => () => {},
        setApprovalHandler: vi.fn(),
        prompt: vi.fn(),
        cancel,
        getUsage: vi.fn(),
        close: vi.fn(),
      },
      input: (async function* () {})(),
      model: 'm1',
    })

    // mark turn running
    session.markTurnStart()
    await session.interrupt()

    expect(cancel).toHaveBeenCalled()
  })

  it('close() calls session.close() and harness.close()', async () => {
    const sessionClose = vi.fn().mockResolvedValue(undefined)
    const harnessClose = vi.fn().mockResolvedValue(undefined)
    const session = new KimiCodeRuntimeSession({
      sessionId: 's1',
      harness: { close: harnessClose },
      session: {
        id: 's1',
        onEvent: () => () => {},
        setApprovalHandler: vi.fn(),
        prompt: vi.fn(),
        cancel: vi.fn(),
        getUsage: vi.fn(),
        close: sessionClose,
      },
      input: (async function* () {})(),
      model: 'm1',
    })

    await session.close()

    expect(sessionClose).toHaveBeenCalled()
    expect(harnessClose).toHaveBeenCalled()
  })

  it('close() is idempotent on dead session', async () => {
    const sessionClose = vi.fn().mockResolvedValue(undefined)
    const harnessClose = vi.fn().mockResolvedValue(undefined)
    const session = new KimiCodeRuntimeSession({
      sessionId: 's1',
      harness: { close: harnessClose },
      session: {
        id: 's1',
        onEvent: () => () => {},
        setApprovalHandler: vi.fn(),
        prompt: vi.fn(),
        cancel: vi.fn(),
        getUsage: vi.fn(),
        close: sessionClose,
      },
      input: (async function* () {})(),
      model: 'm1',
    })

    // Manual dead
    ;(session as unknown as { _status: string })._status = 'dead'
    await session.close()

    expect(sessionClose).not.toHaveBeenCalled()
    expect(harnessClose).not.toHaveBeenCalled()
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
      const session = new KimiCodeRuntimeSession({
        sessionId: 's1',
        harness: { close: vi.fn() },
        session: {
          id: 's1',
          onEvent: () => () => {},
          setApprovalHandler: vi.fn(),
          prompt: vi.fn(),
          cancel: vi.fn(),
          getUsage: vi.fn(),
          getStatus,
          close: vi.fn(),
        },
        input: (async function* () {})(),
        model: 'm1',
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
      const session = new KimiCodeRuntimeSession({
        sessionId: 's1',
        harness: { close: vi.fn() },
        session: {
          id: 's1',
          onEvent: () => () => {},
          setApprovalHandler: vi.fn(),
          prompt: vi.fn(),
          cancel: vi.fn(),
          getUsage: vi.fn(),
          getStatus,
          close: vi.fn(),
        },
        input: (async function* () {})(),
        model: 'm1',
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
      const session = new KimiCodeRuntimeSession({
        sessionId: 's1',
        harness: { close: vi.fn() },
        session: {
          id: 's1',
          onEvent: () => () => {},
          setApprovalHandler: vi.fn(),
          prompt: vi.fn(),
          cancel: vi.fn(),
          getUsage: vi.fn(),
          getStatus,
          close: vi.fn(),
        },
        input: (async function* () {})(),
        model: 'm1',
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
