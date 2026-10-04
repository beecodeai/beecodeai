/**
 * OpenCode converter 单元测试
 *
 * 覆盖 12 种 Part 类型的转换逻辑。
 */

import { describe, expect, it } from 'vitest'
import { convertPart } from '../../src/runtime/shared/opencode-v1-converter'

describe('convertPart', () => {
  // ─── TextPart ───────────────────────────────────────────────────────

  describe('TextPart', () => {
    it('should convert text part with time.end', () => {
      const part = {
        type: 'text',
        id: 'prt_1',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        text: 'Hello world',
        time: { start: 1000, end: 2000 },
      }
      const result = convertPart(part)
      expect(result).toEqual([{ type: 'text', content: 'Hello world' }])
    })

    it('should skip text part without time.end', () => {
      const part = {
        type: 'text',
        id: 'prt_1',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        text: 'Hello',
        time: { start: 1000 },
      }
      const result = convertPart(part)
      expect(result).toEqual([])
    })

    it('should skip text part with empty text', () => {
      const part = {
        type: 'text',
        id: 'prt_1',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        text: '',
        time: { start: 1000, end: 2000 },
      }
      const result = convertPart(part)
      expect(result).toEqual([])
    })

    it('should skip synthetic text part', () => {
      const part = {
        type: 'text',
        id: 'prt_1',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        text: 'Synthetic text',
        synthetic: true,
        time: { start: 1000, end: 2000 },
      }
      const result = convertPart(part)
      expect(result).toEqual([])
    })

    it('should skip ignored text part', () => {
      const part = {
        type: 'text',
        id: 'prt_1',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        text: 'Ignored text',
        ignored: true,
        time: { start: 1000, end: 2000 },
      }
      const result = convertPart(part)
      expect(result).toEqual([])
    })
  })

  // ─── ReasoningPart ──────────────────────────────────────────────────

  describe('ReasoningPart', () => {
    it('should convert reasoning part with text', () => {
      const part = {
        type: 'reasoning',
        id: 'prt_2',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        text: 'Thinking about the problem...',
        time: { start: 1000, end: 2000 },
      }
      const result = convertPart(part)
      expect(result).toEqual([{ type: 'thinking', content: 'Thinking about the problem...' }])
    })

    it('should skip reasoning part without time.end', () => {
      const part = {
        type: 'reasoning',
        id: 'prt_2',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        text: 'Thinking...',
        time: { start: 1000 },
      }
      const result = convertPart(part)
      expect(result).toEqual([])
    })

    it('should skip reasoning part with empty text', () => {
      const part = {
        type: 'reasoning',
        id: 'prt_2',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        text: '',
        time: { start: 1000, end: 2000 },
      }
      const result = convertPart(part)
      expect(result).toEqual([])
    })
  })

  // ─── ToolPart ───────────────────────────────────────────────────────

  describe('ToolPart', () => {
    it('should convert completed tool part', () => {
      const part = {
        type: 'tool',
        id: 'prt_3',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_123',
        tool: 'bash',
        state: {
          status: 'completed',
          input: { command: 'ls -la' },
          output: 'file1.txt\nfile2.txt',
          title: 'ls -la',
          time: { start: 1000, end: 2000 },
        },
      }
      const result = convertPart(part)
      expect(result).toEqual([
        { type: 'tool_use', id: 'call_123', name: 'bash', input: { command: 'ls -la' } },
        { type: 'tool_result', tool_use_id: 'call_123', content: 'file1.txt\nfile2.txt' },
      ])
    })

    it('should stringify non-string output (object)', () => {
      const part = {
        type: 'tool',
        id: 'prt_3a',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_obj',
        tool: 'read',
        state: {
          status: 'completed',
          input: { path: '/tmp/file' },
          output: { lines: 10, size: 256 },
        },
      }
      const result = convertPart(part)
      expect(result).toEqual([
        { type: 'tool_use', id: 'call_obj', name: 'read', input: { path: '/tmp/file' } },
        { type: 'tool_result', tool_use_id: 'call_obj', content: '{"lines":10,"size":256}' },
      ])
    })

    it('should stringify non-string output (number)', () => {
      const part = {
        type: 'tool',
        id: 'prt_3b',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_num',
        tool: 'count',
        state: {
          status: 'completed',
          input: {},
          output: 42,
        },
      }
      const result = convertPart(part)
      expect(result).toEqual([
        { type: 'tool_use', id: 'call_num', name: 'count', input: {} },
        { type: 'tool_result', tool_use_id: 'call_num', content: '42' },
      ])
    })

    it('should preserve falsy value 0 as "0"', () => {
      const part = {
        type: 'tool',
        id: 'prt_3c',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_zero',
        tool: 'check',
        state: {
          status: 'completed',
          input: {},
          output: 0,
        },
      }
      const result = convertPart(part)
      expect(result[1].content).toBe('0')
    })

    it('should preserve falsy value false as "false"', () => {
      const part = {
        type: 'tool',
        id: 'prt_3d',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_false',
        tool: 'check',
        state: {
          status: 'completed',
          input: {},
          output: false,
        },
      }
      const result = convertPart(part)
      expect(result[1].content).toBe('false')
    })

    it('should use empty string for undefined output', () => {
      const part = {
        type: 'tool',
        id: 'prt_3e',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_undef',
        tool: 'noop',
        state: {
          status: 'completed',
          input: {},
        },
      }
      const result = convertPart(part)
      expect(result[1].content).toBe('')
    })

    it('should use empty string for null output', () => {
      const part = {
        type: 'tool',
        id: 'prt_3f',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_null',
        tool: 'noop',
        state: {
          status: 'completed',
          input: {},
          output: null,
        },
      }
      const result = convertPart(part)
      expect(result[1].content).toBe('')
    })

    it('should convert error tool part', () => {
      const part = {
        type: 'tool',
        id: 'prt_4',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_456',
        tool: 'bash',
        state: {
          status: 'error',
          input: { command: 'invalid' },
          error: 'Command not found',
          time: { start: 1000, end: 2000 },
        },
      }
      const result = convertPart(part)
      expect(result).toEqual([
        {
          type: 'tool_result',
          tool_use_id: 'call_456',
          content: 'Command not found',
          is_error: true,
        },
      ])
    })

    it('should stringify non-string error (object)', () => {
      const part = {
        type: 'tool',
        id: 'prt_4a',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_err_obj',
        tool: 'api',
        state: {
          status: 'error',
          input: {},
          error: { code: 'ENOENT', message: 'File not found' },
        },
      }
      const result = convertPart(part)
      expect(result[0].content).toBe('{"code":"ENOENT","message":"File not found"}')
      expect(result[0].is_error).toBe(true)
    })

    it('should use "Unknown error" for undefined error', () => {
      const part = {
        type: 'tool',
        id: 'prt_4b',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_err_undef',
        tool: 'noop',
        state: {
          status: 'error',
          input: {},
        },
      }
      const result = convertPart(part)
      expect(result[0].content).toBe('Unknown error')
    })

    it('should use "Unknown error" for null error', () => {
      const part = {
        type: 'tool',
        id: 'prt_4c',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_err_null',
        tool: 'noop',
        state: {
          status: 'error',
          input: {},
          error: null,
        },
      }
      const result = convertPart(part)
      expect(result[0].content).toBe('Unknown error')
    })

    it('should skip pending tool part', () => {
      const part = {
        type: 'tool',
        id: 'prt_5',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_789',
        tool: 'bash',
        state: {
          status: 'pending',
          input: {},
        },
      }
      const result = convertPart(part)
      expect(result).toEqual([])
    })

    it('should skip running tool part', () => {
      const part = {
        type: 'tool',
        id: 'prt_6',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        callID: 'call_101',
        tool: 'bash',
        state: {
          status: 'running',
          input: { command: 'ls' },
          time: { start: 1000 },
        },
      }
      const result = convertPart(part)
      expect(result).toEqual([])
    })
  })

  // ─── StepStartPart / StepFinishPart ─────────────────────────────────

  describe('StepStartPart', () => {
    it('should convert step-start part', () => {
      const part = {
        type: 'step-start',
        id: 'prt_7',
        sessionID: 'ses_1',
        messageID: 'msg_1',
      }
      const result = convertPart(part)
      expect(result).toEqual([{ type: 'system', subtype: 'step_start', data: {} }])
    })
  })

  describe('StepFinishPart', () => {
    it('should convert step-finish part', () => {
      const part = {
        type: 'step-finish',
        id: 'prt_8',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        reason: 'stop',
        cost: 0.001,
        tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
      }
      const result = convertPart(part)
      expect(result).toEqual([
        {
          type: 'system',
          subtype: 'step_finish',
          data: {
            reason: 'stop',
            cost: 0.001,
            tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      ])
    })
  })

  // ─── SubtaskPart ────────────────────────────────────────────────────

  describe('SubtaskPart', () => {
    it('should convert subtask part', () => {
      const part = {
        type: 'subtask',
        id: 'prt_9',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        prompt: 'Do something',
        description: 'A subtask',
        agent: 'build',
      }
      const result = convertPart(part)
      expect(result).toHaveLength(1)
      expect(result[0].type).toBe('tool_use')
      if (result[0].type === 'tool_use') {
        expect(result[0].name).toBe('Agent')
        expect(result[0].input).toEqual({
          prompt: 'Do something',
          agent: 'build',
          description: 'A subtask',
        })
      }
    })
  })

  // ─── PatchPart ──────────────────────────────────────────────────────

  describe('PatchPart', () => {
    it('should convert patch part', () => {
      const part = {
        type: 'patch',
        id: 'prt_10',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        hash: 'abc123',
        files: ['file1.ts', 'file2.ts'],
      }
      const result = convertPart(part)
      expect(result).toEqual([
        {
          type: 'system',
          subtype: 'patch',
          data: { hash: 'abc123', files: ['file1.ts', 'file2.ts'] },
        },
      ])
    })
  })

  // ─── AgentPart ──────────────────────────────────────────────────────

  describe('AgentPart', () => {
    it('should convert agent part', () => {
      const part = {
        type: 'agent',
        id: 'prt_11',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        name: 'build',
      }
      const result = convertPart(part)
      expect(result).toEqual([
        {
          type: 'system',
          subtype: 'agent',
          data: { name: 'build' },
        },
      ])
    })
  })

  // ─── SnapshotPart ───────────────────────────────────────────────────

  describe('SnapshotPart', () => {
    it('should convert snapshot part', () => {
      const part = {
        type: 'snapshot',
        id: 'prt_12',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        snapshot: 'snap_abc',
      }
      const result = convertPart(part)
      expect(result).toEqual([
        {
          type: 'system',
          subtype: 'snapshot',
          data: { snapshot: 'snap_abc' },
        },
      ])
    })
  })

  // ─── RetryPart ──────────────────────────────────────────────────────

  describe('RetryPart', () => {
    it('should convert retry part', () => {
      const part = {
        type: 'retry',
        id: 'prt_13',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        attempt: 2,
        error: { name: 'APIError', data: { message: 'Rate limited', isRetryable: true } },
        time: { created: 1000 },
      }
      const result = convertPart(part)
      expect(result).toEqual([
        {
          type: 'system',
          subtype: 'retry',
          data: {
            attempt: 2,
            error: { name: 'APIError', data: { message: 'Rate limited', isRetryable: true } },
          },
        },
      ])
    })
  })

  // ─── CompactionPart ─────────────────────────────────────────────────

  describe('CompactionPart', () => {
    it('should convert compaction part', () => {
      const part = {
        type: 'compaction',
        id: 'prt_14',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        auto: true,
      }
      const result = convertPart(part)
      expect(result).toEqual([
        {
          type: 'system',
          subtype: 'compaction',
          data: { auto: true },
        },
      ])
    })
  })

  // ─── FilePart ───────────────────────────────────────────────────────

  describe('FilePart', () => {
    it('should convert file part', () => {
      const part = {
        type: 'file',
        id: 'prt_15',
        sessionID: 'ses_1',
        messageID: 'msg_1',
        mime: 'image/png',
        filename: 'screenshot.png',
        url: 'file:///tmp/screenshot.png',
      }
      const result = convertPart(part)
      expect(result).toEqual([
        {
          type: 'system',
          subtype: 'file',
          data: {
            mime: 'image/png',
            filename: 'screenshot.png',
            url: 'file:///tmp/screenshot.png',
          },
        },
      ])
    })
  })

  // ─── Edge cases ─────────────────────────────────────────────────────

  describe('Edge cases', () => {
    it('should return empty for null/undefined', () => {
      expect(convertPart(null)).toEqual([])
      expect(convertPart(undefined)).toEqual([])
    })

    it('should return empty for object without type', () => {
      expect(convertPart({ id: 'prt_1' })).toEqual([])
    })

    it('should return empty for unknown type', () => {
      expect(convertPart({ type: 'unknown_type' })).toEqual([])
    })
  })
})
