/** Pi event → RuntimeMessage conversion contract. */

import { describe, expect, it } from 'vitest'
import { type PiEvent, piEventToRuntimeMessages } from '../../../src/runtime/pi/converter'

describe('piEventToRuntimeMessages', () => {
  describe('agent lifecycle events', () => {
    it('does not fabricate a Session init from agent_start', () => {
      expect(piEventToRuntimeMessages({ type: 'agent_start' })).toEqual([])
    })

    it('does not fabricate a Session status or termination from agent_settled', () => {
      expect(piEventToRuntimeMessages({ type: 'agent_settled' })).toEqual([])
    })

    it('does not expose agent_end as a Session terminal', () => {
      expect(piEventToRuntimeMessages({ type: 'agent_end' })).toEqual([])
    })
  })

  describe('message_update', () => {
    it('does not project incremental deltas', () => {
      for (const subtype of [
        'text_delta',
        'thinking_delta',
        'toolcall_delta',
        'text_start',
        'text_end',
        'thinking_start',
        'thinking_end',
        'start',
        'done',
        'error',
      ]) {
        const event: PiEvent = {
          type: 'message_update',
          assistantMessageEvent: { type: subtype, contentIndex: 0, delta: 'x' },
        }
        expect(piEventToRuntimeMessages(event)).toEqual([])
      }
    })
  })

  describe('message_end', () => {
    it('projects complete assistant text and thinking in order', () => {
      const event: PiEvent = {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '先思考', thinkingSignature: 'sig-1' },
            { type: 'text', text: '再回答' },
          ],
        },
      }

      expect(piEventToRuntimeMessages(event)).toEqual([
        { type: 'thinking', content: '先思考', signature: 'sig-1' },
        { type: 'text', content: '再回答' },
      ])
    })

    it('skips a signature-only thinking block instead of projecting an empty card', () => {
      const event: PiEvent = {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', thinkingSignature: 'sig-only' },
            { type: 'text', text: '正常回复' },
          ],
        },
      }

      expect(piEventToRuntimeMessages(event)).toEqual([{ type: 'text', content: '正常回复' }])
    })

    it('skips a whitespace-only thinking block', () => {
      const event: PiEvent = {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '  \n ', thinkingSignature: 'sig-only' }],
        },
      }

      expect(piEventToRuntimeMessages(event)).toEqual([])
    })

    it('skips assistant toolCall blocks because tool_execution_start owns tool_use', () => {
      const event: PiEvent = {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 't' },
            { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
          ],
        },
      }

      expect(piEventToRuntimeMessages(event)).toEqual([{ type: 'thinking', content: 't' }])
    })

    it.each(['user', 'toolResult'] as const)(
      'does not fabricate assistant output from role=%s',
      (role) => {
        const event: PiEvent = {
          type: 'message_end',
          message: { role, content: [{ type: 'text', text: `${role} content` }] },
        }

        expect(piEventToRuntimeMessages(event)).toEqual([])
      },
    )

    it('ignores a missing message', () => {
      expect(piEventToRuntimeMessages({ type: 'message_end' })).toEqual([])
    })
  })

  describe('tool execution', () => {
    it('projects tool_execution_start as tool_use', () => {
      const event: PiEvent = {
        type: 'tool_execution_start',
        toolCallId: 'call_123',
        toolName: 'bash',
        args: { command: 'echo hi' },
      }

      expect(piEventToRuntimeMessages(event)).toEqual([
        {
          type: 'tool_use',
          id: 'call_123',
          name: 'bash',
          input: { command: 'echo hi' },
        },
      ])
    })

    it('drops nested tool events from codemode scripts', () => {
      expect(
        piEventToRuntimeMessages({
          type: 'tool_execution_start',
          toolCallId: 'call_1/1',
          toolName: 'read',
          args: { path: 'models.json' },
          parentToolCallId: 'call_1',
        }),
      ).toEqual([])
      expect(
        piEventToRuntimeMessages({
          type: 'tool_execution_end',
          toolCallId: 'call_1/1',
          toolName: 'read',
          result: { content: [{ type: 'text', text: 'nested output' }] },
          isError: false,
          parentToolCallId: 'call_1',
        }),
      ).toEqual([])
    })

    it('projects only the real text content from a tool result wrapper', () => {
      const result = piEventToRuntimeMessages({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        toolName: 'bash',
        result: {
          content: [
            { type: 'text', text: 'first line\n' },
            { type: 'text', text: 'second line' },
          ],
          details: { exitCode: 0, internal: true },
        },
        isError: false,
      })

      expect(result).toEqual([
        {
          type: 'tool_result',
          tool_use_id: 'call_1',
          content: 'first line\nsecond line',
          is_error: false,
        },
      ])
    })

    it('maps Pi image content to the existing SDK image block shape', () => {
      const result = piEventToRuntimeMessages({
        type: 'tool_execution_end',
        toolCallId: 'call_image',
        toolName: 'read',
        result: {
          content: [
            { type: 'text', text: 'screenshot' },
            { type: 'image', data: 'base64-data', mimeType: 'image/png' },
          ],
        },
        isError: false,
      })

      expect(result[0]).toEqual({
        type: 'tool_result',
        tool_use_id: 'call_image',
        content: [
          { type: 'text', text: 'screenshot' },
          {
            type: 'image',
            source: { type: 'base64', data: 'base64-data', mediaType: 'image/png' },
          },
        ],
        is_error: false,
      })
    })

    it('preserves the tool error flag', () => {
      const result = piEventToRuntimeMessages({
        type: 'tool_execution_end',
        toolCallId: 'call_2',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'fail' }] },
        isError: true,
      })

      expect(result[0]).toMatchObject({
        type: 'tool_result',
        tool_use_id: 'call_2',
        is_error: true,
      })
    })

    it('projects the promoted bash status as a structured tool_status', () => {
      const promoted = piEventToRuntimeMessages({
        type: 'tool_execution_end',
        toolCallId: 'call_promoted',
        toolName: 'bash',
        result: {
          content: [{ type: 'text', text: '[not finished] Moved to background after 120s' }],
          details: { bashStatus: 'running' },
        },
        isError: false,
      })
      expect(promoted[0]).toMatchObject({
        type: 'tool_result',
        tool_use_id: 'call_promoted',
        is_error: false,
        tool_status: 'running',
      })

      // 没有该 details 的普通结果不出现字段（旧会话 / 旧数据回退）。
      const finished = piEventToRuntimeMessages({
        type: 'tool_execution_end',
        toolCallId: 'call_finished',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'hi' }], details: {} },
        isError: false,
      })
      expect(finished[0]).not.toHaveProperty('tool_status')
    })

    it('rejects an invalid Pi tool result instead of displaying its wrapper', () => {
      expect(() =>
        piEventToRuntimeMessages({
          type: 'tool_execution_end',
          toolCallId: 'call_3',
          toolName: 'grep',
          result: { matches: 3 },
          isError: false,
        }),
      ).toThrow('invalid Pi tool result content')
    })
  })

  describe('custom messages', () => {
    it('projects the pi bash background notification as a system message', () => {
      const result = piEventToRuntimeMessages({
        type: 'message_end',
        message: {
          role: 'custom',
          customType: 'pi-bash-background',
          content: 'Background bash job finished: exit 0.',
          display: false,
          details: {
            kind: 'bash_background_finished',
            status: 'finished',
            exitCode: 0,
            command: 'sleep 130; echo background-done',
            outputPath: '/tmp/bash-jobs/x/output.log',
          },
        },
      })

      expect(result).toEqual([
        {
          type: 'system',
          subtype: 'bash_background_finished',
          data: {
            kind: 'bash_background_finished',
            status: 'finished',
            exitCode: 0,
            command: 'sleep 130; echo background-done',
            outputPath: '/tmp/bash-jobs/x/output.log',
          },
        },
      ])
    })

    it('ignores other custom messages', () => {
      expect(
        piEventToRuntimeMessages({
          type: 'message_end',
          message: {
            role: 'custom',
            customType: 'some-other-extension',
            content: 'x',
            display: false,
          },
        }),
      ).toEqual([])
    })
  })

  describe('turn_end', () => {
    it.each(['stop', 'error', 'aborted'])(
      'keeps stopReason=%s raw without completing the business turn',
      (stopReason) => {
        expect(
          piEventToRuntimeMessages({
            type: 'turn_end',
            message: { stopReason, errorMessage: 'detail' },
          }),
        ).toEqual([])
      },
    )
  })

  it('keeps other internal events normalized-empty', () => {
    for (const type of [
      'turn_start',
      'message_start',
      'compaction_start',
      'model_select',
      'auto_retry_start',
      'auto_retry_end',
    ]) {
      expect(piEventToRuntimeMessages({ type } as PiEvent)).toEqual([])
    }
  })

  describe('compaction_end', () => {
    it('emits one context_compaction on successful compaction', () => {
      expect(
        piEventToRuntimeMessages({
          type: 'compaction_end',
          reason: 'threshold',
          result: { summary: 'x' },
          aborted: false,
          willRetry: false,
        }),
      ).toEqual([{ type: 'system', subtype: 'context_compaction', data: {} }])
    })

    it('emits nothing when aborted, failed, or without result', () => {
      for (const event of [
        {
          type: 'compaction_end' as const,
          reason: 'threshold',
          result: { summary: 'x' },
          aborted: true,
          willRetry: false,
        },
        {
          type: 'compaction_end' as const,
          reason: 'threshold',
          result: undefined,
          aborted: false,
          willRetry: false,
          errorMessage: 'Compaction failed',
        },
        {
          type: 'compaction_end' as const,
          reason: 'threshold',
          result: undefined,
          aborted: false,
          willRetry: false,
        },
      ]) {
        expect(piEventToRuntimeMessages(event as PiEvent)).toEqual([])
      }
    })
  })
})
