import { describe, expect, it } from 'vitest'
import { convertSessionUpdate } from '../../src/runtime/goose/converter'
import type { RuntimeMessage } from '../../src/runtime/types'

describe('convertSessionUpdate', () => {
  // ─── agent_message_chunk ──────────────────────────────────────────────

  it('converts agent_message_chunk with text content', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Hello world' },
    })
    expect(msgs).toEqual<RuntimeMessage[]>([{ type: 'text', content: 'Hello world' }])
  })

  it('skips agent_message_chunk without text', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
    })
    expect(msgs).toEqual([])
  })

  it('skips agent_message_chunk with non-text content', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image' },
    })
    expect(msgs).toEqual([])
  })

  // ─── agent_thought_chunk ─────────────────────────────────────────────

  it('converts agent_thought_chunk', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Let me think...' },
    })
    expect(msgs).toEqual<RuntimeMessage[]>([{ type: 'thinking', content: 'Let me think...' }])
  })

  // ─── user_message_chunk ──────────────────────────────────────────────

  it('converts user_message_chunk (history replay)', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'Previous user message' },
    })
    expect(msgs).toEqual<RuntimeMessage[]>([
      { type: 'user_text', content: 'Previous user message' },
    ])
  })

  // ─── tool_call ───────────────────────────────────────────────────────

  it('converts tool_call to tool_use using kind before dynamic title', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_001',
      title: 'Reading file...',
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: 'file.txt' },
    })
    expect(msgs).toEqual<RuntimeMessage[]>([
      {
        type: 'tool_use',
        id: 'call_001',
        name: 'read',
        input: { path: 'file.txt' },
      },
    ])
  })

  it.each([
    ['shell', 'Bash', { command: 'pwd' }, { command: 'pwd' }],
    [
      'read',
      'Read',
      { path: 'src/a.ts', line: 3, limit: 4 },
      { file_path: 'src/a.ts', line: 3, limit: 4 },
    ],
    [
      'write',
      'Write',
      { path: 'src/a.ts', content: 'next' },
      { file_path: 'src/a.ts', content: 'next' },
    ],
    [
      'edit',
      'Edit',
      { path: 'src/a.ts', before: 'old', after: 'new' },
      { file_path: 'src/a.ts', old_string: 'old', new_string: 'new' },
    ],
  ])('maps developer/%s to canonical %s tool input', (toolName, canonicalName, rawInput, input) => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: `call_${toolName}`,
      title: `dynamic title for ${toolName}`,
      kind: 'other',
      rawInput,
      _meta: { goose: { toolCall: { extensionName: 'developer', toolName } } },
    })

    expect(msgs).toEqual<RuntimeMessage[]>([
      {
        type: 'tool_use',
        id: `call_${toolName}`,
        name: canonicalName,
        input,
      },
    ])
  })

  it('uses stable Goose identity for non-developer tools', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_todo',
      title: 'changing display title',
      rawInput: { todos: [] },
      _meta: { goose: { toolCall: { extensionName: 'todo', toolName: 'todo__todo_write' } } },
    })

    expect(msgs[0]).toMatchObject({ name: 'todo/todo__todo_write', input: { todos: [] } })
  })

  it('uses kind as fallback name when title missing', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_002',
      kind: 'execute',
      status: 'in_progress',
    })
    expect(msgs[0]!.name).toBe('execute')
  })

  it('uses unknown name when both title and kind missing', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_003',
      status: 'in_progress',
    })
    expect(msgs[0]!.name).toBe('unknown')
  })

  it('skips tool_call without toolCallId', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call',
      title: 'No ID',
      status: 'in_progress',
    })
    expect(msgs).toEqual([])
  })

  // ─── tool_call_update ────────────────────────────────────────────────

  it('converts tool_call_update completed to tool_result', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_001',
      status: 'completed',
      rawOutput: 'File content here',
    })
    expect(msgs).toEqual<RuntimeMessage[]>([
      {
        type: 'tool_result',
        tool_use_id: 'call_001',
        content: 'File content here',
        is_error: false,
      },
    ])
  })

  it('converts tool_call_update failed to tool_result with is_error', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_002',
      status: 'failed',
      rawOutput: 'Permission denied',
    })
    expect(msgs[0]!.is_error).toBe(true)
    expect(msgs[0]!.tool_use_id).toBe('call_002')
  })

  it('skips tool_call_update in_progress', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_001',
      status: 'in_progress',
    })
    expect(msgs).toEqual([])
  })

  it('serializes non-string tool output', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_003',
      status: 'completed',
      rawOutput: { result: 42 },
    })
    expect(msgs[0]!.content).toBe('{"result":42}')
  })

  it('uses visible content before structured rawOutput when both are present', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_timeout',
      status: 'failed',
      rawOutput: { timed_out: true },
      content: [{ type: 'content', content: { type: 'text', text: 'command timed out after 1s' } }],
    })

    expect(msgs[0]!.content).toBe('command timed out after 1s')
  })

  it('extracts text from ToolCallContent array', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_004',
      status: 'completed',
      content: [{ type: 'text', text: 'File content from content array' }],
    })
    expect(msgs[0]!.content).toBe('File content from content array')
  })

  it('extracts every nested ACP Content(Text) block in order', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_nested',
      status: 'failed',
      content: [
        { type: 'content', content: { type: 'text', text: 'exit code: 1' } },
        { type: 'content', content: { type: 'text', text: 'command not found' } },
      ],
    })

    expect(msgs[0]).toMatchObject({
      content: 'exit code: 1\ncommand not found',
      is_error: true,
    })
  })

  it('preserves unknown ACP content instead of returning an empty result', () => {
    const content = [{ type: 'content', content: { type: 'image', data: 'abc' } }]
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_image',
      status: 'completed',
      content,
    })

    expect(msgs[0]!.content).toBe(
      `Unsupported ACP tool content variant: ${JSON.stringify(content[0])}`,
    )
  })

  it('preserves mixed known and unknown ACP content in source order with a diagnostic', () => {
    const unknown = { type: 'content', content: { type: 'image', data: 'abc' } }
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_mixed',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'text', text: 'before' } },
        unknown,
        { type: 'text', text: 'after' },
      ],
    })

    expect(msgs[0]!.content).toBe(
      `before\nUnsupported ACP tool content variant: ${JSON.stringify(unknown)}\nafter`,
    )
  })

  it('keeps an explicitly empty content list as a genuinely empty result', () => {
    const msgs = convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_empty',
      status: 'completed',
      content: [],
    })

    expect(msgs[0]!.content).toBe('')
  })

  // ─── plan ────────────────────────────────────────────────────────────

  it('converts plan to system message', () => {
    const planData = { entries: [{ description: 'Step 1' }] }
    const msgs = convertSessionUpdate({
      sessionUpdate: 'plan',
      plan: planData,
    })
    expect(msgs).toEqual<RuntimeMessage[]>([
      {
        type: 'system',
        subtype: 'plan',
        data: { plan: planData },
      },
    ])
  })

  it('skips plan without plan field', () => {
    const msgs = convertSessionUpdate({ sessionUpdate: 'plan' })
    expect(msgs).toEqual([])
  })

  // ─── ignored events ──────────────────────────────────────────────────

  it.each([
    'usage_update',
    'available_commands_update',
    'config_option_update',
    'current_mode_update',
    'session_info_update',
  ])('ignores %s', (type) => {
    const msgs = convertSessionUpdate({ sessionUpdate: type })
    expect(msgs).toEqual([])
  })

  // ─── edge cases ──────────────────────────────────────────────────────

  it('ignores event with undefined sessionUpdate', () => {
    const msgs = convertSessionUpdate({})
    expect(msgs).toEqual([])
  })

  it('ignores event with null sessionUpdate', () => {
    const msgs = convertSessionUpdate({ sessionUpdate: null })
    expect(msgs).toEqual([])
  })

  it('ignores unknown sessionUpdate type', () => {
    const msgs = convertSessionUpdate({ sessionUpdate: 'unknown_event_type' })
    expect(msgs).toEqual([])
  })
})
