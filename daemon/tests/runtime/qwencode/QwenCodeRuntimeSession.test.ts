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

      const normalized: unknown[] = []
      const controlFacts: unknown[] = []
      for await (const output of session.messages()) {
        if (output.rawContentType === 'control_fact') controlFacts.push(output.raw)
        else normalized.push(output.normalized[0]) // v4.3 unwrap
      }

      // system/init 现在只产 TurnStarted（turn 边界），不再产输入回执。
      expect(controlFacts).toEqual([{ type: 'TurnStarted' }])
      expect(normalized).toHaveLength(3)
      expect((normalized[0] as { type: string }).type).toBe('system')
      expect((normalized[1] as { type: string }).type).toBe('assistant')
      expect((normalized[2] as { type: string }).type).toBe('result')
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

    it('主动 close 后 SDK transport 终止错误按预期结束，不上抛', async () => {
      let rejectNext: ((error: Error) => void) | null = null
      const query = {
        interrupt: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        getContextUsage: vi.fn(),
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise<IteratorResult<never>>((_resolve, reject) => {
              rejectNext = reject
            }),
        }),
      }
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
      })

      const done = (async () => {
        for await (const _output of session.messages()) {
          // drain
        }
      })()
      await new Promise((resolve) => setTimeout(resolve, 0))

      await session.close()
      rejectNext!(new Error('CLI process terminated by signal SIGTERM'))

      await expect(done).resolves.toBeUndefined()
    })

    it('未 close 时 query 迭代器抛错，messages() 继续上抛', async () => {
      const query = {
        interrupt: vi.fn(),
        close: vi.fn(),
        getContextUsage: vi.fn(),
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(new Error('CLI crashed unexpectedly')),
        }),
      }
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
      })

      const iterate = (async () => {
        for await (const _output of session.messages()) {
          // drain
        }
      })()

      await expect(iterate).rejects.toThrow('CLI crashed unexpectedly')
    })
  })

  describe('input signals', () => {
    it('无 system/init 时 prompt() 受理即产 InputConsumed，messages() 及时 yield', async () => {
      // 没有任何 SDK 消息：回执不能依赖 system/init。
      const { query } = makeMockQuery([])
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
        inbox: { push: vi.fn().mockResolvedValue(true), close: vi.fn() } as never,
      })

      await session.prompt({ inputId: 'evt:1', text: 'hello' })

      const signals: Array<{ type: string; inputId?: string }> = []
      for await (const output of session.messages()) {
        if (output.rawContentType === 'control_fact') {
          signals.push(output.raw as { type: string; inputId?: string })
        }
      }

      expect(signals).toEqual([{ type: 'InputConsumed', inputId: 'evt:1' }])
    })

    it('system/init 只产 TurnStarted，不重复产 InputConsumed', async () => {
      const messages = [
        { type: 'system', subtype: 'init', sessionId: 191205 },
        { type: 'result', subtype: 'success', result: 'ok', is_error: false },
      ]
      const { query } = makeMockQuery(messages)
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
        inbox: { push: vi.fn().mockResolvedValue(true), close: vi.fn() } as never,
      })

      await session.prompt({ inputId: 'evt:1', text: 'hello' })

      const signals: Array<{ type: string; inputId?: string }> = []
      for await (const output of session.messages()) {
        if (output.rawContentType === 'control_fact') {
          signals.push(output.raw as { type: string; inputId?: string })
        }
      }

      expect(signals).toEqual([
        { type: 'InputConsumed', inputId: 'evt:1' },
        { type: 'TurnStarted' },
      ])
    })

    it('多条输入各自恰好一条回执，顺序与提交一致', async () => {
      const messages = [
        { type: 'system', subtype: 'init', sessionId: 191205 },
        { type: 'result', subtype: 'success', result: 'first', is_error: false },
        { type: 'system', subtype: 'init', sessionId: 191205 },
        { type: 'result', subtype: 'success', result: 'second', is_error: false },
      ]
      const { query } = makeMockQuery(messages)
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
        inbox: { push: vi.fn().mockResolvedValue(true), close: vi.fn() } as never,
      })

      await session.prompt({ inputId: 'evt:1', text: 'first' })
      await session.prompt({ inputId: 'evt:2', text: 'second' })

      const signals: Array<{ type: string; inputId?: string }> = []
      for await (const output of session.messages()) {
        if (output.rawContentType === 'control_fact') {
          signals.push(output.raw as { type: string; inputId?: string })
        }
      }

      expect(signals).toEqual([
        { type: 'InputConsumed', inputId: 'evt:1' },
        { type: 'InputConsumed', inputId: 'evt:2' },
        { type: 'TurnStarted' },
        { type: 'TurnStarted' },
      ])
      expect(signals.filter((signal) => signal.type === 'InputConsumed')).toHaveLength(2)
    })

    it('prompt() 在 messages() 迭代前产出的回执不会丢（query 不出消息也不影响）', async () => {
      let resolveNext: ((result: IteratorResult<never>) => void) | null = null
      const query = {
        interrupt: vi.fn(),
        close: vi.fn(),
        getContextUsage: vi.fn(),
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise<IteratorResult<never>>((resolve) => {
              resolveNext = resolve
            }),
        }),
      }
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
        inbox: { push: vi.fn().mockResolvedValue(true), close: vi.fn() } as never,
      })

      await session.prompt({ inputId: 'evt:1', text: 'hello' })

      const iterator = session.messages()
      const first = await iterator.next()
      expect(first.value?.rawContentType).toBe('control_fact')
      expect(first.value?.raw).toEqual({ type: 'InputConsumed', inputId: 'evt:1' })

      resolveNext?.({ done: true, value: undefined as never })
      await iterator.return(undefined as never)
    })

    it('messages() 已 parked 时 prompt() 的回执仍会 yield（不丢信号）', async () => {
      let resolveNext: ((result: IteratorResult<never>) => void) | null = null
      const query = {
        interrupt: vi.fn(),
        close: vi.fn(),
        getContextUsage: vi.fn(),
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise<IteratorResult<never>>((resolve) => {
              resolveNext = resolve
            }),
        }),
      }
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
        inbox: { push: vi.fn().mockResolvedValue(true), close: vi.fn() } as never,
      })

      const signals: unknown[] = []
      const done = (async () => {
        for await (const output of session.messages()) {
          if (output.rawContentType === 'control_fact') signals.push(output.raw)
        }
      })()

      // 让 messages() 先 park 在 race 上（lifecyclePull 已注册），再 prompt。
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(resolveNext).not.toBeNull()

      await session.prompt({ inputId: 'evt:1', text: 'hello' })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(signals).toEqual([{ type: 'InputConsumed', inputId: 'evt:1' }])

      resolveNext?.({ done: true, value: undefined as never })
      await done
    })

    it('close() 唤醒 parked 的 messages()，生成器正常结束', async () => {
      let resolveNext: ((result: IteratorResult<never>) => void) | null = null
      const close = vi.fn(async () => {
        resolveNext?.({ done: true, value: undefined as never })
      })
      const query = {
        interrupt: vi.fn(),
        close,
        getContextUsage: vi.fn(),
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise<IteratorResult<never>>((resolve) => {
              resolveNext = resolve
            }),
        }),
      }
      const session = new QwenCodeRuntimeSession({
        sessionId: 191205,
        runtimeSessionId: 'qwen-native-001',
        query: query as never,
        inbox: { push: vi.fn().mockResolvedValue(true), close: vi.fn() } as never,
      })

      const done = (async () => {
        for await (const _output of session.messages()) {
          // drain
        }
      })()
      await new Promise((resolve) => setTimeout(resolve, 0))

      await session.close()
      await done
      expect(close).toHaveBeenCalledOnce()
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
