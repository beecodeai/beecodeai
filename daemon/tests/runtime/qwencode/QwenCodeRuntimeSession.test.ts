/**
 * QwenCodeRuntimeSession 单元测试
 *
 * 验证 IRuntimeSession 的 4 个方法：
 * - sessionId
 * - messages() 直通 Query 消息
 * - interrupt() 委托 query.interrupt()
 * - close() 委托 query.close()
 */

import { describe, expect, it, vi } from 'vitest'
import { QwenCodeRuntimeSession } from '../../../src/runtime/qwencode/QwenCodeRuntimeSession'

function makeMockQuery(messages: Array<{ type: string; [key: string]: unknown }> = []) {
  const interrupt = vi.fn().mockResolvedValue(undefined)
  const close = vi.fn().mockResolvedValue(undefined)
  const getContextUsage = vi.fn().mockResolvedValue(null)

  async function* generator() {
    for (const msg of messages) {
      yield msg
    }
  }
  const iterator = generator()

  return {
    query: {
      interrupt,
      close,
      getContextUsage,
      [Symbol.asyncIterator]: () => iterator,
    },
    interrupt,
    close,
    getContextUsage,
  }
}

describe('QwenCodeRuntimeSession', () => {
  it('sessionId 正确', () => {
    const { query } = makeMockQuery()
    const session = new QwenCodeRuntimeSession({
      sessionId: 191205,
      runtimeSessionId: 'qwen-native-001',
      query: query as never,
    })
    expect(session.sessionId).toBe(191205)
    expect(session.runtimeSessionId).toBe('qwen-native-001')
  })

  it('prompt 使用真实 Qwen session ID', async () => {
    const { query } = makeMockQuery()
    const push = vi.fn().mockResolvedValue(true)
    const session = new QwenCodeRuntimeSession({
      sessionId: 191205,
      runtimeSessionId: 'qwen-native-001',
      query: query as never,
      inbox: { push, close: vi.fn() } as never,
    })

    await session.prompt({ inputId: crypto.randomUUID(), text: 'hello' })

    expect(push).toHaveBeenCalledWith({
      type: 'user',
      session_id: 'qwen-native-001',
      message: { role: 'user', content: 'hello' },
      parent_tool_use_id: null,
    })
  })

  it('prompt 在 inbox 关闭竞态中不误报 accepted', async () => {
    const { query } = makeMockQuery()
    const session = new QwenCodeRuntimeSession({
      sessionId: 191205,
      query: query as never,
      inbox: { push: vi.fn().mockResolvedValue(false), close: vi.fn() } as never,
    })

    await expect(session.prompt({ inputId: crypto.randomUUID(), text: 'late' })).resolves.toEqual({
      disposition: 'dropped',
      reason: 'session-closing',
    })
  })

  describe('messages', () => {
    it('直通 Query 产出的消息', async () => {
      const messages = [
        { type: 'system', subtype: 'init', sessionId: 335153, model: 'test' },
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
        },
        { type: 'result', subtype: 'success', result: 'done', is_error: false },
      ]
      const { query } = makeMockQuery(messages)
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      const results = []
      for await (const output of session.messages()) {
        const msg = output.normalized[0] // v4.3 unwrap {
        results.push(msg)
      }

      expect(results).toHaveLength(3)
      expect((results[0] as { type: string }).type).toBe('system')
      expect((results[1] as { type: string }).type).toBe('assistant')
      expect((results[2] as { type: string }).type).toBe('result')
    })

    it.each(['thinking_tokens', 'task_started', 'task_notification'])(
      'keeps system/%s in raw audit data but excludes it from normalized messages',
      async (subtype) => {
        const message = { type: 'system', subtype, sessionId: 335153 }
        const { query } = makeMockQuery([message])
        const session = new QwenCodeRuntimeSession({
          sessionId: 191205,
          query: query as never,
        })

        const outputs = []
        for await (const output of session.messages()) outputs.push(output)

        expect(outputs).toEqual([{ raw: message, normalized: [], rawContentType: 'sdk_message' }])
      },
    )

    it('空消息流正常结束', async () => {
      const { query } = makeMockQuery([])
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      const results = []
      for await (const output of session.messages()) {
        const msg = output.normalized[0] // v4.3 unwrap {
        results.push(msg)
      }

      expect(results).toHaveLength(0)
    })
  })

  describe('input signals', () => {
    it('每条输入在对应的 system/init 处产 TurnStarted + InputConsumed（FIFO 顺序）', async () => {
      const messages = [
        { type: 'system', subtype: 'init', sessionId: 191205 },
        { type: 'result', subtype: 'success', result: 'first', is_error: false },
        { type: 'system', subtype: 'init', sessionId: 191205 },
        { type: 'result', subtype: 'success', result: 'second', is_error: false },
      ]
      const { query } = makeMockQuery(messages)
      const push = vi.fn().mockResolvedValue(true)
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
        inbox: { push, close: vi.fn() } as never,
      })

      await session.prompt({ inputId: 'evt:1', text: 'first' })
      await session.prompt({ inputId: 'evt:2', text: 'second' })

      const signals: Array<{ type: string; inputId?: string }> = []
      const normalized: unknown[] = []
      for await (const output of session.messages()) {
        if (output.rawContentType === 'control_fact') {
          signals.push(output.raw as { type: string; inputId?: string })
        } else {
          normalized.push(output.normalized[0])
        }
      }

      // 两条输入 = 两个 system/init = 两组 TurnStarted + InputConsumed，顺序与提交一致。
      expect(signals).toEqual([
        { type: 'TurnStarted' },
        { type: 'InputConsumed', inputId: 'evt:1' },
        { type: 'TurnStarted' },
        { type: 'InputConsumed', inputId: 'evt:2' },
      ])
      expect(normalized).toHaveLength(4)
    })

    it('没有待消费输入时 system/init 不产信号', async () => {
      const messages = [{ type: 'system', subtype: 'init', sessionId: 191205 }]
      const { query } = makeMockQuery(messages)
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      const outputs = []
      for await (const output of session.messages()) outputs.push(output)

      expect(outputs.every((output) => output.rawContentType !== 'control_fact')).toBe(true)
      expect(outputs).toHaveLength(1)
    })
  })

  describe('interrupt', () => {
    it('maps the Qwen cancellation result after an acknowledged interrupt to the canonical terminal', async () => {
      const cancelled = {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        error: { message: 'Operation cancelled.' },
      }
      const { query } = makeMockQuery([cancelled])
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
      })

      await session.interrupt()
      const outputs = []
      for await (const output of session.messages()) outputs.push(output)

      expect(outputs).toEqual([
        {
          raw: cancelled,
          normalized: [
            expect.objectContaining({
              type: 'result',
              subtype: 'success',
              is_error: false,
              terminal_reason: 'aborted_streaming',
            }),
          ],
          rawContentType: 'sdk_message',
        },
      ])
    })

    it('keeps a Qwen cancellation-shaped error when no local interrupt was requested', async () => {
      const failed = {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        error: { message: 'Operation cancelled.' },
      }
      const { query } = makeMockQuery([failed])
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
      })

      const outputs = []
      for await (const output of session.messages()) outputs.push(output)

      expect(outputs).toEqual([
        { raw: failed, normalized: [failed], rawContentType: 'sdk_message' },
      ])
    })

    it('委托 query.interrupt()', async () => {
      const { query, interrupt } = makeMockQuery()
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      await session.interrupt()
      expect(interrupt).toHaveBeenCalled()
    })

    it('interrupt 抛错时静默忽略', async () => {
      const { query, interrupt } = makeMockQuery()
      interrupt.mockRejectedValue(new Error('aborted'))
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      // 不应抛错
      await session.interrupt()
      expect(interrupt).toHaveBeenCalled()
    })
  })

  describe('close', () => {
    it('委托 query.close()', async () => {
      const { query, close } = makeMockQuery()
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      await session.close()
      expect(close).toHaveBeenCalled()
    })

    it('propagates Query close failures instead of reporting a false clean close', async () => {
      const { query, close } = makeMockQuery()
      close.mockRejectedValue(new Error('CLI did not close'))
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      await expect(session.close()).rejects.toThrow('CLI did not close')
    })

    it('concurrent close callers observe the same cleanup failure', async () => {
      const { query, close } = makeMockQuery()
      close.mockRejectedValue(new Error('CLI did not close'))
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      const first = session.close()
      const second = session.close()

      await expect(first).rejects.toThrow('CLI did not close')
      await expect(second).rejects.toThrow('CLI did not close')
      expect(close).toHaveBeenCalledOnce()
    })
  })

  // ── getContextUsage ────────────────────────────────────────────────

  describe('getContextUsage', () => {
    it('映射 QwenCode CLI 字段到统一 envelope', async () => {
      const { query, getContextUsage } = makeMockQuery()
      getContextUsage.mockResolvedValue({
        totalTokens: 1500,
        contextWindowSize: 32000,
        modelName: 'qwen-coder-plus',
      })
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      const result = await session.getContextUsage()

      expect(result).toEqual({
        status: 'available',
        level: 'full',
        usage: {
          totalTokens: 1500,
          maxTokens: 32000,
          rawMaxTokens: 32000,
          percentage: (1500 / 32000) * 100,
          model: 'qwen-coder-plus',
          source: 'qwencode.getContextUsage',
        },
      })
    })

    it('使用 maxTokens 优先于 contextWindowSize', async () => {
      const { query, getContextUsage } = makeMockQuery()
      getContextUsage.mockResolvedValue({
        totalTokens: 1000,
        maxTokens: 64000,
        contextWindowSize: 32000, // 应被忽略
        model: 'qwen',
      })
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      const result = await session.getContextUsage()
      expect(result.status).toBe('available')
      expect(result.usage?.maxTokens).toBe(64000)
    })

    it('空数据返回 unavailable', async () => {
      const { query } = makeMockQuery()
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      const result = await session.getContextUsage()

      expect(result).toEqual({
        status: 'unavailable',
        reason: 'no_data',
        message: 'Qwen Code SDK getContextUsage() 返回空数据。',
      })
    })

    it('getContextUsage 调用失败时返回 unavailable', async () => {
      const { query, getContextUsage } = makeMockQuery()
      const realError = new Error('CLI connection lost')
      getContextUsage.mockRejectedValue(realError)
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        query: query as never,
      })

      const result = await session.getContextUsage()

      expect(result).toEqual({
        status: 'unavailable',
        reason: 'no_data',
        message: 'Qwen Code SDK getContextUsage() 调用失败。',
      })
    })
  })
})
