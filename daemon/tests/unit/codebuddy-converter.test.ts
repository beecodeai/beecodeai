/**
 * converter.ts 单元测试 — CodeBuddy Message → SDKMessage 转换正确性
 */

import { describe, expect, it } from 'vitest'
import { convertCodeBuddyMessage } from '../../src/runtime/codebuddy/converter'

describe('convertCodeBuddyMessage', () => {
  it('system/init → system/init SDKMessage', () => {
    const result = convertCodeBuddyMessage({
      type: 'system',
      subtype: 'init',
      session_id: 'test-session-1',
      model: 'deepseek-v4-pro',
      tools: ['Bash', 'Read'],
      mcp_servers: [],
      permissionMode: 'bypassPermissions',
      uuid: 'uuid-1',
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('system')
    const sys = result as Record<string, unknown>
    expect(sys.subtype).toBe('init')
    expect(sys.session_id).toBe('test-session-1')
    expect(sys.model).toBe('deepseek-v4-pro')
  })

  it('assistant → assistant SDKMessage (text block)', () => {
    const result = convertCodeBuddyMessage({
      type: 'assistant',
      uuid: 'uuid-2',
      session_id: 's1',
      message: {
        id: 'msg-1',
        type: 'message',
        role: 'assistant',
        model: 'deepseek-v4-pro',
        content: [{ type: 'text', text: 'hello world' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 50 },
      },
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('assistant')
    const asst = result as Record<string, unknown>
    expect(asst.message?.role).toBe('assistant')
    expect(asst.message?.content).toEqual([{ type: 'text', text: 'hello world' }])
  })

  it('assistant → assistant SDKMessage (tool_use block)', () => {
    const result = convertCodeBuddyMessage({
      type: 'assistant',
      uuid: 'uuid-3',
      session_id: 's1',
      message: {
        id: 'msg-2',
        type: 'message',
        role: 'assistant',
        model: 'deepseek-v4-pro',
        content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'ls' } }],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 50 },
      },
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('assistant')
    const asst = result as Record<string, unknown>
    expect(asst.message?.content).toEqual([
      { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'ls' } },
    ])
  })

  it('user → user SDKMessage', () => {
    const result = convertCodeBuddyMessage({
      type: 'user',
      uuid: 'uuid-4',
      session_id: 's1',
      message: {
        role: 'user',
        content: 'hello',
      },
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('user')
    const usr = result as Record<string, unknown>
    expect(usr.message?.role).toBe('user')
    expect(usr.message?.content).toBe('hello')
  })

  it('result/success → result SDKMessage', () => {
    const result = convertCodeBuddyMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'uuid-5',
      session_id: 's1',
      duration_ms: 1000,
      duration_api_ms: 800,
      is_error: false,
      num_turns: 3,
      result: 'Task completed',
      total_cost_usd: 0.01,
      usage: { input_tokens: 200, output_tokens: 100 },
      permission_denials: [],
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('result')
    const res = result as Record<string, unknown>
    expect(res.subtype).toBe('success')
    expect(res.is_error).toBe(false)
    expect(res.num_turns).toBe(3)
  })

  it('result/error → result SDKMessage with errors', () => {
    const result = convertCodeBuddyMessage({
      type: 'result',
      subtype: 'error_during_execution',
      uuid: 'uuid-6',
      session_id: 's1',
      duration_ms: 500,
      duration_api_ms: 300,
      is_error: true,
      num_turns: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 50, output_tokens: 10 },
      permission_denials: [],
      errors: ['API error: bad request'],
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('result')
    const res = result as Record<string, unknown>
    expect(res.subtype).toBe('error_during_execution')
    expect(res.is_error).toBe(true)
    expect(res.errors).toEqual(['API error: bad request'])
  })

  it('file-history-snapshot → null (跳过)', () => {
    const result = convertCodeBuddyMessage({
      type: 'file-history-snapshot',
      timestamp: 1234567890,
      isSnapshotUpdate: false,
      snapshot: { messageId: 'm1', trackedFileBackups: {} },
    } as never)
    expect(result).toBeNull()
  })

  it('stream_event → null (跳过, includePartialMessages=false)', () => {
    const result = convertCodeBuddyMessage({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'h' } },
      parent_tool_use_id: null,
      uuid: 'uuid-7',
      session_id: 's1',
    } as never)
    expect(result).toBeNull()
  })

  it('system/compact_boundary → system SDKMessage', () => {
    const result = convertCodeBuddyMessage({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'uuid-8',
      session_id: 's1',
      compact_metadata: { trigger: 'auto', pre_tokens: 50000 },
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('system')
    const sys = result as Record<string, unknown>
    expect(sys.subtype).toBe('compact_boundary')
  })

  it('error → result/error SDKMessage', () => {
    const result = convertCodeBuddyMessage({
      type: 'error',
      error: 'Connection failed',
      session_id: 's1',
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('result')
    const res = result as Record<string, unknown>
    expect(res.subtype).toBe('error_during_execution')
    expect(res.is_error).toBe(true)
    expect(res.errors).toEqual(['Connection failed'])
  })
})
