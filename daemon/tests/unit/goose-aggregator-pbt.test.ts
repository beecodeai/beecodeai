/**
 * goose-aggregator PBT — adversarial bug-finding tests
 *
 * 被测代码：daemon/src/runtime/goose/chunk-aggregator.ts
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { ChunkAggregator } from '../../src/runtime/goose/chunk-aggregator'

// ─── 测试 ──────────────────────────────────────────────────────────────

describe('ChunkAggregator — adversarial PBT', () => {
  // BUG FINDING: 所有 chunk 的 text 之和 = flush 后 message 的 content 之和
  it('所有 chunk 的 text 之和 = flush 后 message 的 content 之和', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            // 正常 text chunk
            fc.record({
              sessionUpdate: fc.constant('agent_message_chunk' as const),
              content: fc.record({
                type: fc.constant('text' as const),
                text: fc.string({ minLength: 1, maxLength: 20 }),
              }),
              _meta: fc.constant(undefined),
            }),
            // 正常 thinking chunk
            fc.record({
              sessionUpdate: fc.constant('agent_thought_chunk' as const),
              content: fc.record({
                type: fc.constant('text' as const),
                text: fc.string({ minLength: 1, maxLength: 20 }),
              }),
              _meta: fc.constant(undefined),
            }),
            // ⚠️ 非 text chunk（如 image / tool_use 等类型）— 应 flush 而不丢数据
            fc.record({
              sessionUpdate: fc.constant('agent_message_chunk' as const),
              content: fc.record({ type: fc.constant('image' as const), data: fc.string() }),
              _meta: fc.constant(undefined),
            }),
          ),
          { minLength: 1, maxLength: 30 },
        ),
        (chunks) => {
          const agg = new ChunkAggregator()

          // 计算总输入字符数
          let totalInput = 0
          for (const c of chunks) {
            if (c.content.type === 'text') {
              totalInput += c.content.text.length
            }
          }

          for (const c of chunks) {
            agg.put(c)
          }

          const msgs = agg.flushAndDrain()

          // 计算总输出字符数
          let totalOutput = 0
          for (const m of msgs) {
            if ((m.type === 'text' || m.type === 'thinking') && typeof m.content === 'string') {
              totalOutput += m.content.length
            }
          }

          // 输入输出字符数应相等
          return totalInput === totalOutput
        },
      ),
      { numRuns: 500 },
    )
  })

  // BUG FINDING: non-text chunk 不应该让前后 text chunk 错误合并
  it('non-text chunk 前后的 text 不应合并为一条消息', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 10 }),
        fc.string({ minLength: 1, maxLength: 10 }),
        (beforeText, afterText) => {
          const agg = new ChunkAggregator()
          agg.put({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: beforeText },
          })
          // 插入非 text chunk
          agg.put({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'x' } })
          agg.put({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: afterText },
          })

          const msgs = agg.flushAndDrain()
          // 应该产生 2 条 text 消息，而不是 1 条合并的
          const textMsgs = msgs.filter((m) => m.type === 'text' && typeof m.content === 'string')
          // BUG: 当前实现导致 non-text chunk 不 flush buffer → 前后 text 错误合并
          return textMsgs.length === 2
        },
      ),
      { numRuns: 500 },
    )
  })
})
