/**
 * PiRuntime 单元测试 — converter
 *
 * 验证 Pi event → RuntimeMessage 转换正确性。
 */

import { describe, expect, it } from 'vitest'
import {
  type PiEvent,
  type PiModelInfo,
  piEventToRuntimeMessages,
} from '../../../src/runtime/pi/converter'

describe('piEventToRuntimeMessages', () => {
  describe('agent_start → init', () => {
    const modelInfo: PiModelInfo = { provider: 'deepseek', modelId: 'deepseek-v4-pro' }

    it('映射为 init 消息（带 model）', () => {
      const result = piEventToRuntimeMessages({ type: 'agent_start' }, modelInfo)
      expect(result).toHaveLength(1)
      expect(result[0]).toEqual({
        type: 'init',
        session_id: '',
        model: 'deepseek/deepseek-v4-pro',
      })
    })

    it('无 model info 时 model 为空字符串', () => {
      const result = piEventToRuntimeMessages({ type: 'agent_start' })
      expect(result[0]!.model).toBe('')
    })
  })

  describe('agent_settled → terminated', () => {
    it('映射为 terminated 消息', () => {
      const result = piEventToRuntimeMessages({ type: 'agent_settled' })
      expect(result).toHaveLength(1)
      expect(result[0]).toEqual({ type: 'terminated', reason: 'agent_settled' })
    })
  })

  describe('agent_end → 无消息', () => {
    it('不产生消息（单次循环结束≠session死亡）', () => {
      const result = piEventToRuntimeMessages({ type: 'agent_end' })
      expect(result).toHaveLength(0)
    })
  })

  describe('message_update', () => {
    it('text_delta → text', () => {
      const event: PiEvent = {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello!' },
      }
      const result = piEventToRuntimeMessages(event)
      expect(result).toEqual([{ type: 'text', content: 'Hello!' }])
    })

    it('thinking_delta → thinking', () => {
      const event: PiEvent = {
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_delta',
          contentIndex: 0,
          delta: 'Let me think...',
        },
      }
      const result = piEventToRuntimeMessages(event)
      expect(result).toEqual([{ type: 'thinking', content: 'Let me think...' }])
    })

    it('空 delta 不产消息', () => {
      const event: PiEvent = {
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '' },
      }
      expect(piEventToRuntimeMessages(event)).toHaveLength(0)
    })

    it('text_start/end/thinking_start/end 不产消息', () => {
      for (const subtype of [
        'thinking_start',
        'thinking_end',
        'text_start',
        'text_end',
        'start',
        'done',
        'error',
      ] as const) {
        const event: PiEvent = {
          type: 'message_update',
          assistantMessageEvent: { type: subtype, contentIndex: 0 },
        }
        expect(piEventToRuntimeMessages(event)).toHaveLength(0)
      }
    })
  })

  describe('tool_execution_start → tool_use', () => {
    it('映射正确', () => {
      const event: PiEvent = {
        type: 'tool_execution_start',
        toolCallId: 'call_123',
        toolName: 'bash',
        args: { command: 'echo hi' },
      }
      const result = piEventToRuntimeMessages(event)
      expect(result).toEqual([
        {
          type: 'tool_use',
          id: 'call_123',
          name: 'bash',
          input: { command: 'echo hi' },
        },
      ])
    })
  })

  describe('tool_execution_end → tool_result', () => {
    it('正常结果', () => {
      const result = piEventToRuntimeMessages({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        toolName: 'bash',
        result: 'ok',
        isError: false,
      })
      expect(result[0]).toMatchObject({
        type: 'tool_result',
        tool_use_id: 'call_1',
        is_error: false,
      })
    })

    it('错误结果', () => {
      const result = piEventToRuntimeMessages({
        type: 'tool_execution_end',
        toolCallId: 'call_2',
        toolName: 'bash',
        result: 'fail',
        isError: true,
      })
      expect(result[0]).toMatchObject({
        type: 'tool_result',
        tool_use_id: 'call_2',
        is_error: true,
      })
    })

    it('对象结果序列化为 JSON', () => {
      const result = piEventToRuntimeMessages({
        type: 'tool_execution_end',
        toolCallId: 'call_3',
        toolName: 'grep',
        result: { matches: 3 },
        isError: false,
      })
      expect(result[0]!.content).toContain('"matches"')
    })
  })

  describe('turn_end → result', () => {
    it('正常完成', () => {
      const result = piEventToRuntimeMessages({
        type: 'turn_end',
        message: { stopReason: 'stop' },
      })
      expect(result[0]).toMatchObject({ type: 'result', status: 'success', text: 'stop' })
    })

    it('错误结束', () => {
      const result = piEventToRuntimeMessages({
        type: 'turn_end',
        message: { stopReason: 'error', errorMessage: 'rate limit' },
      })
      expect(result[0]).toMatchObject({ type: 'result', status: 'error', text: 'rate limit' })
    })

    it('中断 (aborted)', () => {
      const result = piEventToRuntimeMessages({
        type: 'turn_end',
        message: { stopReason: 'aborted', errorMessage: 'User aborted' },
      })
      expect(result[0]).toMatchObject({ type: 'result', status: 'error' })
    })
  })

  describe('不产生消息的事件', () => {
    it('agent_end / turn_start / message_start / message_end / agent_settled 之外的非匹配事件', () => {
      for (const type of [
        'turn_start',
        'message_start',
        'message_end',
        'agent_end',
        'compaction_start',
        'compaction_end',
        'model_select',
        'auto_retry_start',
        'auto_retry_end',
      ]) {
        expect(piEventToRuntimeMessages({ type } as PiEvent)).toHaveLength(0)
      }
    })
  })
})
