/**
 * converter.ts 单元测试 — CodeBuddy Message → SDKMessage 转换正确性
 *
 * 覆盖所有 12 种 Message 类型、content block 变体、边界情况。
 * 测试数据参照真实 SDK 流捕获结果（tmp/real-messages.json）。
 */

import { describe, expect, it } from 'vitest'
import { convertCodeBuddyMessage } from '../../src/runtime/codebuddy/converter'

// ─── system messages ───────────────────────────────────────────────────

describe('system messages', () => {
  it('init → system/init SDKMessage with all fields', () => {
    const result = convertCodeBuddyMessage({
      type: 'system',
      subtype: 'init',
      session_id: 'test-session-1',
      model: 'deepseek-v4-pro',
      tools: ['Bash', 'Read'],
      mcp_servers: [{ name: 'test', status: 'connected' }],
      permissionMode: 'bypassPermissions',
      slash_commands: ['help', 'init'],
      uuid: 'uuid-1',
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('system')
    const sys = result as Record<string, unknown>
    expect(sys.subtype).toBe('init')
    expect(sys.session_id).toBe('test-session-1')
    expect(sys.model).toBe('deepseek-v4-pro')
    expect(sys.tools).toEqual(['Bash', 'Read'])
    expect(sys.mcp_servers).toEqual([{ name: 'test', status: 'connected' }])
    expect(sys.permissionMode).toBe('bypassPermissions')
    expect(sys.slash_commands).toEqual(['help', 'init'])
  })

  it('compact_boundary → system/compact_boundary SDKMessage', () => {
    const result = convertCodeBuddyMessage({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'uuid-cb',
      session_id: 's1',
      compact_metadata: { trigger: 'auto', pre_tokens: 50000 },
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('system')
    const sys = result as Record<string, unknown>
    expect(sys.subtype).toBe('compact_boundary')
  })

  it('status → null (skip, compacting 通知不对外暴露)', () => {
    const result = convertCodeBuddyMessage({
      type: 'system',
      subtype: 'status',
      status: 'compacting',
      uuid: 'uuid-st',
      session_id: 's1',
    } as never)

    expect(result).toBeNull()
  })
})

// ─── assistant messages ────────────────────────────────────────────────

describe('assistant messages', () => {
  it('text block → assistant SDKMessage', () => {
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

  it('tool_use block → assistant SDKMessage', () => {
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

  it('thinking block → assistant SDKMessage (透传 thinking)', () => {
    // 真实数据：deepseek-v4-pro 会产生 thinking content block
    const result = convertCodeBuddyMessage({
      type: 'assistant',
      uuid: 'uuid-think',
      session_id: 's1',
      message: {
        id: 'msg-think',
        type: 'message',
        role: 'assistant',
        model: 'deepseek-v4-pro',
        content: [
          {
            type: 'thinking',
            thinking: 'I should use Bash to run the command',
            signature: 'sig-123',
          },
        ],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('assistant')
    const asst = result as Record<string, unknown>
    expect(asst.message?.role).toBe('assistant')
    expect(asst.message?.content).toEqual([
      { type: 'thinking', thinking: 'I should use Bash to run the command', signature: 'sig-123' },
    ])
  })

  it('empty content → assistant SDKMessage (content=[])', () => {
    // 真实数据：thinking 和 tool_use 之间可能出现空 content 消息
    const result = convertCodeBuddyMessage({
      type: 'assistant',
      uuid: 'uuid-empty',
      session_id: 's1',
      message: {
        id: 'msg-empty',
        type: 'message',
        role: 'assistant',
        model: 'deepseek-v4-pro',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('assistant')
    const asst = result as Record<string, unknown>
    expect(asst.message?.role).toBe('assistant')
    expect(asst.message?.content).toEqual([])
  })

  it('mixed blocks → assistant SDKMessage (thinking + text + tool_use)', () => {
    const result = convertCodeBuddyMessage({
      type: 'assistant',
      uuid: 'uuid-mix',
      session_id: 's1',
      message: {
        id: 'msg-mix',
        type: 'message',
        role: 'assistant',
        model: 'deepseek-v4-pro',
        content: [
          { type: 'thinking', thinking: 'Plan...', signature: 'sig-1' },
          { type: 'text', text: 'Here is the result' },
        ],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 200, output_tokens: 80 },
      },
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('assistant')
    const asst = result as Record<string, unknown>
    expect(asst.message?.content).toHaveLength(2)
    expect((asst.message?.content as Array<Record<string, unknown>>)[0].type).toBe('thinking')
    expect((asst.message?.content as Array<Record<string, unknown>>)[1].type).toBe('text')
  })

  it('parent_tool_use_id → 透传到 SDKMessage', () => {
    const result = convertCodeBuddyMessage({
      type: 'assistant',
      uuid: 'uuid-sub',
      session_id: 's1',
      message: {
        id: 'msg-sub',
        type: 'message',
        role: 'assistant',
        model: 'deepseek-v4-pro',
        content: [{ type: 'text', text: 'sub agent result' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 50, output_tokens: 20 },
      },
      parent_tool_use_id: 'call_sub_001',
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('assistant')
    const asst = result as Record<string, unknown>
    expect(asst.parent_tool_use_id).toBe('call_sub_001')
  })
})

// ─── user messages ─────────────────────────────────────────────────────

describe('user messages', () => {
  it('text content → user SDKMessage', () => {
    const result = convertCodeBuddyMessage({
      type: 'user',
      uuid: 'uuid-4',
      session_id: 's1',
      message: { role: 'user', content: 'hello' },
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('user')
    const usr = result as Record<string, unknown>
    expect(usr.message?.role).toBe('user')
    expect(usr.message?.content).toBe('hello')
  })

  it('tool_result block → user SDKMessage', () => {
    // 真实数据：工具执行结果以 user message 形式出现
    const result = convertCodeBuddyMessage({
      type: 'user',
      uuid: 'uuid-tr',
      session_id: 's1',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_001',
            content: 'stdout output',
            is_error: false,
          },
        ],
      },
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('user')
    const usr = result as Record<string, unknown>
    expect(usr.message?.role).toBe('user')
    expect(usr.message?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'call_001', content: 'stdout output', is_error: false },
    ])
  })

  it('tool_result (error) → user SDKMessage with is_error', () => {
    const result = convertCodeBuddyMessage({
      type: 'user',
      uuid: 'uuid-err',
      session_id: 's1',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_002',
            content: 'command not found',
            is_error: true,
          },
        ],
      },
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('user')
    const usr = result as Record<string, unknown>
    const blocks = usr.message?.content as Array<Record<string, unknown>>
    expect(blocks[0].is_error).toBe(true)
  })

  it('parent_tool_use_id → 透传到 SDKMessage', () => {
    const result = convertCodeBuddyMessage({
      type: 'user',
      uuid: 'uuid-sub-u',
      session_id: 's1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_sub', content: 'ok' }],
      },
      parent_tool_use_id: 'call_sub_u_001',
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('user')
    const usr = result as Record<string, unknown>
    expect(usr.parent_tool_use_id).toBe('call_sub_u_001')
  })
})

// ─── result messages ───────────────────────────────────────────────────

describe('result messages', () => {
  it('success → result/success SDKMessage', () => {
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
    expect(res.total_cost_usd).toBe(0.01)
    expect(res.result).toBe('Task completed')
    expect(res.usage).toEqual({ input_tokens: 200, output_tokens: 100 })
  })

  it('error → result/error SDKMessage with errors', () => {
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

  it('success without errors field → 不展开 errors', () => {
    // 验证条件展开: is_error=false 时不添加 errors
    const result = convertCodeBuddyMessage({
      type: 'result',
      subtype: 'success',
      uuid: 'uuid-7',
      session_id: 's1',
      duration_ms: 100,
      duration_api_ms: 80,
      is_error: false,
      num_turns: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 10, output_tokens: 5 },
      permission_denials: [],
    } as never)

    expect(result).not.toBeNull()
    const res = result as Record<string, unknown>
    expect(res.is_error).toBe(false)
    expect('errors' in res).toBe(false)
  })
})

// ─── error messages ────────────────────────────────────────────────────

describe('error messages', () => {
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
    expect(res.result).toBe('Connection failed')
  })

  it('error with _requestId → 保留 _requestId 和 session_id', () => {
    // 修复后：_requestId 和 session_id 被保留
    const result = convertCodeBuddyMessage({
      type: 'error',
      error: 'API rate limit',
      session_id: 's1',
      _requestId: 'req-abc-123',
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('result')
    const res = result as Record<string, unknown>
    expect(res.is_error).toBe(true)
    expect(res.errors).toEqual(['API rate limit'])
    expect(res._requestId).toBe('req-abc-123')
    expect(res.session_id).toBe('s1')
  })
})

// ─── skipped messages (return null) ────────────────────────────────────

describe('skipped messages', () => {
  it('stream_event → null (includePartialMessages=false)', () => {
    const result = convertCodeBuddyMessage({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'h' } },
      parent_tool_use_id: null,
      uuid: 'uuid-se',
      session_id: 's1',
    } as never)
    expect(result).toBeNull()
  })

  it('file-history-snapshot → null', () => {
    const result = convertCodeBuddyMessage({
      type: 'file-history-snapshot',
      timestamp: 1234567890,
      isSnapshotUpdate: false,
      snapshot: { messageId: 'm1', trackedFileBackups: {} },
    } as never)
    expect(result).toBeNull()
  })

  it('topic → null', () => {
    const result = convertCodeBuddyMessage({
      type: 'topic',
      topic: 'My conversation',
      session_id: 's1',
    } as never)
    expect(result).toBeNull()
  })

  it('ai-title → null', () => {
    const result = convertCodeBuddyMessage({
      type: 'ai-title',
      title: 'Auto-generated title',
      session_id: 's1',
    } as never)
    expect(result).toBeNull()
  })

  it('tool_progress → null', () => {
    const result = convertCodeBuddyMessage({
      type: 'tool_progress',
      tool_use_id: 'call_001',
      progress: { elapsed_seconds: 5 },
    } as never)
    expect(result).toBeNull()
  })

  it('unknown future type → null (不抛异常, 降级)', () => {
    // 上游 SDK 新增消息类型时，不抛异常，静默跳过
    const result = convertCodeBuddyMessage({
      type: 'some-future-event',
      data: 'whatever',
    } as never)
    expect(result).toBeNull()
  })
})

// ─── 防御性 / 边界情况 ──────────────────────────────────────────────────

describe('defensive cases', () => {
  it('missing message field → assistant defaults to empty content', () => {
    const result = convertCodeBuddyMessage({
      type: 'assistant',
      uuid: 'uuid-no-msg',
      session_id: 's1',
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('assistant')
    const asst = result as Record<string, unknown>
    expect(asst.message?.content).toEqual([])
  })

  it('missing message field → user defaults to empty content', () => {
    const result = convertCodeBuddyMessage({
      type: 'user',
      uuid: 'uuid-no-msg',
      session_id: 's1',
      parent_tool_use_id: null,
    } as never)

    expect(result).not.toBeNull()
    expect(result!.type).toBe('user')
    const usr = result as Record<string, unknown>
    expect(usr.message?.content).toEqual([])
  })

  it('missing model field in init → undefined (不抛异常)', () => {
    const result = convertCodeBuddyMessage({
      type: 'system',
      subtype: 'init',
      session_id: 's1',
      tools: [],
      permissionMode: 'bypassPermissions',
    } as never)

    expect(result).not.toBeNull()
    const sys = result as Record<string, unknown>
    expect(sys.subtype).toBe('init')
    expect(sys.model).toBeUndefined()
  })
})

// ─── 对抗性测试：发现真实 bug ───────────────────────────────────────────
//
// 以下测试记录 converter 实际行为和正确行为之间的差距。
// 每一项标记了当前状态（bug/ok）和修复后的预期行为。

describe('bug: _requestId 在所有消息类型上被丢弃', () => {
  // 真实数据中每条消息都带 _requestId（Message & { _requestId?: string }）

  it('error → _requestId 保留', () => {
    const result = convertCodeBuddyMessage({
      type: 'error',
      error: 'boom',
      _requestId: 'req-error-1',
    } as never)
    expect(result).not.toBeNull()
    const res = result as Record<string, unknown>
    expect(res._requestId).toBe('req-error-1')
  })

  it('assistant → _requestId 保留', () => {
    const result = convertCodeBuddyMessage({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      _requestId: 'req-asst-1',
    } as never)
    expect(result).not.toBeNull()
    expect((result as Record<string, unknown>)._requestId).toBe('req-asst-1')
  })

  it('user → _requestId 保留', () => {
    const result = convertCodeBuddyMessage({
      type: 'user',
      message: { role: 'user', content: 'hi' },
      _requestId: 'req-user-1',
    } as never)
    expect(result).not.toBeNull()
    expect((result as Record<string, unknown>)._requestId).toBe('req-user-1')
  })

  it('result → _requestId 保留', () => {
    const result = convertCodeBuddyMessage({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      total_cost_usd: 0,
      usage: {},
      _requestId: 'req-result-1',
    } as never)
    expect(result).not.toBeNull()
    expect((result as Record<string, unknown>)._requestId).toBe('req-result-1')
  })

  it('无 _requestId → 不附加该字段', () => {
    const result = convertCodeBuddyMessage({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    } as never)
    expect(result).not.toBeNull()
    expect('_requestId' in (result as Record<string, unknown>)).toBe(false)
  })
})

describe('error 映射质量（已修复）', () => {
  it('error 的 session_id 保留', () => {
    const result = convertCodeBuddyMessage({
      type: 'error',
      error: 'fail',
      session_id: 'sess-xyz',
    } as never)
    expect(result).not.toBeNull()
    const res = result as Record<string, unknown>
    expect(res.session_id).toBe('sess-xyz')
  })

  it('error 字段为 undefined → 兜底 "Unknown error"', () => {
    const result = convertCodeBuddyMessage({
      type: 'error',
      session_id: 's1',
    } as never)
    expect(result).not.toBeNull()
    const res = result as Record<string, unknown>
    expect(res.result).toBe('Unknown error')
    expect(res.errors).toEqual(['Unknown error'])
  })

  it('error 字段为 null → 兜底 "Unknown error"', () => {
    const result = convertCodeBuddyMessage({
      type: 'error',
      error: null,
      session_id: 's1',
    } as never)
    expect(result).not.toBeNull()
    const res = result as Record<string, unknown>
    expect(res.result).toBe('Unknown error')
    expect(res.errors).toEqual(['Unknown error'])
  })

  it('error 字段为 object → String() 转换', () => {
    const result = convertCodeBuddyMessage({
      type: 'error',
      error: { code: 500, message: 'Internal' },
    } as never)
    expect(result).not.toBeNull()
    const res = result as Record<string, unknown>
    expect(typeof res.result).toBe('string')
    expect(res.errors).toEqual([res.result])
  })

  it('无 session_id → 不附加该字段', () => {
    const result = convertCodeBuddyMessage({
      type: 'error',
      error: 'boom',
    } as never)
    expect(result).not.toBeNull()
    expect('session_id' in (result as Record<string, unknown>)).toBe(false)
  })
})

describe('convertResultMessage errors 展开（已修复）', () => {
  it('is_error=true 缺少 errors → 返回空数组而不静默丢弃', () => {
    const result = convertCodeBuddyMessage({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      num_turns: 1,
      total_cost_usd: 0,
      usage: {},
    } as never)

    expect(result).not.toBeNull()
    const res = result as Record<string, unknown>
    expect(res.is_error).toBe(true)
    expect(res.errors).toEqual([])
  })

  it('is_error=false → 不展开 errors', () => {
    const result = convertCodeBuddyMessage({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      total_cost_usd: 0,
      usage: {},
    } as never)

    expect(result).not.toBeNull()
    const res = result as Record<string, unknown>
    expect('errors' in res).toBe(false)
  })
})

// ─── SDKMessage schema 验证 ────────────────────────────────────────────

describe('SDKMessage schema validation', () => {
  it('所有产出有合法的 SDKMessage type 值', () => {
    const testCases = [
      convertCodeBuddyMessage({
        type: 'system',
        subtype: 'init',
        session_id: 's1',
        model: 'm1',
        tools: [],
        permissionMode: 'bypassPermissions',
      } as never),
      convertCodeBuddyMessage({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      } as never),
      convertCodeBuddyMessage({ type: 'user', message: { role: 'user', content: 'hi' } } as never),
      convertCodeBuddyMessage({
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        total_cost_usd: 0,
        usage: {},
      } as never),
      convertCodeBuddyMessage({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        num_turns: 1,
        total_cost_usd: 0,
        usage: {},
        errors: ['e1'],
      } as never),
      convertCodeBuddyMessage({ type: 'error', error: 'err' } as never),
    ]

    const validTypes = ['assistant', 'user', 'result', 'system']
    for (const msg of testCases) {
      if (msg === null) continue
      expect(msg.type).toBeTruthy()
      expect(validTypes).toContain(msg.type)
    }
  })
})
