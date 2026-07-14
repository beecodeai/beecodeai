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
      sessionId: 'ses-001',
      query: query as never,
    })
    expect(session.sessionId).toBe('ses-001')
  })

  describe('messages', () => {
    it('直通 Query 产出的消息', async () => {
      const messages = [
        { type: 'system', subtype: 'init', session_id: 's1', model: 'test' },
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
        },
        { type: 'result', subtype: 'success', result: 'done', is_error: false },
      ]
      const { query } = makeMockQuery(messages)
      const session = new QwenCodeRuntimeSession({
        sessionId: 'ses-001',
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

    it('空消息流正常结束', async () => {
      const { query } = makeMockQuery([])
      const session = new QwenCodeRuntimeSession({
        sessionId: 'ses-001',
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

  describe('interrupt', () => {
    it('委托 query.interrupt()', async () => {
      const { query, interrupt } = makeMockQuery()
      const session = new QwenCodeRuntimeSession({
        sessionId: 'ses-001',
        query: query as never,
      })

      await session.interrupt()
      expect(interrupt).toHaveBeenCalled()
    })

    it('interrupt 抛错时静默忽略', async () => {
      const { query, interrupt } = makeMockQuery()
      interrupt.mockRejectedValue(new Error('aborted'))
      const session = new QwenCodeRuntimeSession({
        sessionId: 'ses-001',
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
        sessionId: 'ses-001',
        query: query as never,
      })

      await session.close()
      expect(close).toHaveBeenCalled()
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
        sessionId: 'ses-001',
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
        sessionId: 'ses-001',
        query: query as never,
      })

      const result = await session.getContextUsage()
      expect(result.status).toBe('available')
      expect(result.usage?.maxTokens).toBe(64000)
    })

    it('空数据返回 unavailable', async () => {
      const { query } = makeMockQuery()
      const session = new QwenCodeRuntimeSession({
        sessionId: 'ses-001',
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
        sessionId: 'ses-001',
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
