/**
 * toSDKMessage 单元测试 — 共享 RuntimeMessage → SDKMessage 转换
 *
 * 重点验证 thinking 映射为 Anthropic 原生 thinking content block
 * （webapp ThinkingBlockView 原生支持折叠展示），而非被当成 text 正文。
 */

import { describe, expect, it } from 'vitest'
import { toSDKMessage } from '../../src/runtime/types'

describe('toSDKMessage', () => {
  describe('thinking → thinking content block', () => {
    it('映射为 thinking block（非 text），signature 默认空串', () => {
      const sdk = toSDKMessage({ type: 'thinking', content: '思考内容' })
      expect(sdk).toEqual({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '思考内容', signature: '' }],
        },
        parent_tool_use_id: null,
      })
    })

    it('携带 signature（来自 Pi ThinkingContent.thinkingSignature）', () => {
      const sdk = toSDKMessage({ type: 'thinking', content: '思考', signature: 'sig-1' })
      expect(sdk).toMatchObject({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '思考', signature: 'sig-1' }],
        },
      })
    })
  })

  describe('text → text content block（回归保护）', () => {
    it('仍映射为 text block，不受 thinking 改动影响', () => {
      const sdk = toSDKMessage({ type: 'text', content: '正文' })
      expect(sdk).toEqual({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '正文' }],
        },
        parent_tool_use_id: null,
      })
    })
  })
})
