/**
 * Codex ThreadEvent → RuntimeMessage 转换测试
 *
 * 基于 @openai/codex-sdk@0.142.3 真实类型定义。
 * 只断言消息类型和结构，不断言 AI 回复内容。
 */

import type {
  AgentMessageItem,
  CommandExecutionItem,
  FileChangeItem,
  McpToolCallItem,
  ReasoningItem,
  ThreadErrorEvent,
  ThreadStartedEvent,
  TodoListItem,
  TurnCompletedEvent,
  TurnFailedEvent,
  WebSearchItem,
} from '@openai/codex-sdk'
import { describe, expect, it } from 'vitest'
import { convertThreadEvent } from '../../../src/runtime/codex/message-mapper'
import type { RuntimeMessage } from '../../../src/runtime/types'
import { toSDKMessage } from '../../../src/runtime/types'

// ─── helpers ────────────────────────────────────────────────────────

function makeThreadStarted(id = 'thr_test123'): ThreadStartedEvent {
  return { type: 'thread.started', thread_id: id }
}

function makeTurnCompleted(
  input = 100,
  cached = 0,
  output = 50,
  reasoning = 20,
): TurnCompletedEvent {
  return {
    type: 'turn.completed',
    usage: {
      input_tokens: input,
      cached_input_tokens: cached,
      output_tokens: output,
      reasoning_output_tokens: reasoning,
    },
  }
}

function makeTurnFailed(msg = 'something went wrong'): TurnFailedEvent {
  return { type: 'turn.failed', error: { message: msg } }
}

function makeAgentMsg(id: string, text: string): AgentMessageItem {
  return { id, type: 'agent_message', text }
}

function makeReasoning(id: string, text: string): ReasoningItem {
  return { id, type: 'reasoning', text }
}

function makeCommand(
  id: string,
  command: string,
  output: string,
  exitCode: number,
  status: CommandExecutionItem['status'],
): CommandExecutionItem {
  return {
    id,
    type: 'command_execution',
    command,
    aggregated_output: output,
    exit_code: exitCode,
    status,
  }
}

function makeFileChange(
  id: string,
  changes: FileChangeItem['changes'],
  status: FileChangeItem['status'],
): FileChangeItem {
  return { id, type: 'file_change', changes, status }
}

function makeMcpCall(
  id: string,
  server: string,
  tool: string,
  args: unknown,
  status: McpToolCallItem['status'],
  result?: McpToolCallItem['result'],
  error?: McpToolCallItem['error'],
): McpToolCallItem {
  return { id, type: 'mcp_tool_call', server, tool, arguments: args, status, result, error }
}

function makeTodoList(id: string, items: TodoListItem['items']): TodoListItem {
  return { id, type: 'todo_list', items }
}

function makeThreadError(msg: string): ThreadErrorEvent {
  return { type: 'error', message: msg }
}

// ─── tests ──────────────────────────────────────────────────────────

describe('convertThreadEvent', () => {
  // ── thread.started ──────────────────────────────────────────────

  it('converts thread.started → init RuntimeMessage', () => {
    const event = makeThreadStarted('thr_abc')
    const msgs = convertThreadEvent(event)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'init',
      session_id: 'thr_abc',
      model: 'codex',
    })
  })

  // ── turn.completed ──────────────────────────────────────────────

  it('converts turn.completed → result RuntimeMessage with usage', () => {
    const event = makeTurnCompleted(100, 0, 50, 20)
    const msgs = convertThreadEvent(event)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'result',
      status: 'success',
      text: 'Turn completed',
      usage: {
        input_tokens: 100,
        cached_input_tokens: 0,
        output_tokens: 50,
        reasoning_output_tokens: 20,
      },
    })
  })

  // ── turn.failed ────────────────────────────────────────────────

  it('converts turn.failed → result RuntimeMessage with error', () => {
    const event = makeTurnFailed('model overloaded')
    const msgs = convertThreadEvent(event)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'result',
      status: 'error',
      text: 'model overloaded',
    })
  })

  // ── agent_message ──────────────────────────────────────────────

  it('converts item.completed(agent_message) → text RuntimeMessage', () => {
    const item = makeAgentMsg('msg_1', 'Hello from Codex')
    const msgs = convertThreadEvent({ type: 'item.completed', item })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'text',
      content: 'Hello from Codex',
    })
  })

  // ── reasoning ──────────────────────────────────────────────────

  it('converts item.completed(reasoning) → thinking RuntimeMessage', () => {
    const item = makeReasoning('r_1', 'Let me think about this...')
    const msgs = convertThreadEvent({ type: 'item.completed', item })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'thinking',
      content: 'Let me think about this...',
    })
  })

  // ── command_execution ──────────────────────────────────────────

  it('converts item.completed(command_execution) → tool_use + tool_result', () => {
    const item = makeCommand('cmd_1', 'ls -la', 'file1.txt\nfile2.txt', 0, 'completed')
    const msgs = convertThreadEvent({ type: 'item.completed', item })
    expect(msgs).toHaveLength(2)

    // 第一条：tool_use
    expect(msgs[0]).toMatchObject({
      type: 'tool_use',
      name: 'Bash',
    })
    const toolUse = msgs[0] as Extract<RuntimeMessage, { type: 'tool_use' }>
    expect(toolUse.input).toMatchObject({ command: 'ls -la' })
    expect(typeof toolUse.id).toBe('string')

    // 第二条：tool_result
    expect(msgs[1]).toMatchObject({
      type: 'tool_result',
      content: 'file1.txt\nfile2.txt',
      is_error: false,
    })
    const toolResult = msgs[1] as Extract<RuntimeMessage, { type: 'tool_result' }>
    expect(toolResult.tool_use_id).toBe(toolUse.id)
  })

  it('marks command_execution tool_result as error on non-zero exit', () => {
    const item = makeCommand('cmd_2', 'cat /nonexistent', 'No such file', 1, 'completed')
    const msgs = convertThreadEvent({ type: 'item.completed', item })
    expect(msgs).toHaveLength(2)
    expect(msgs[0].type).toBe('tool_use')
    expect(msgs[1]).toMatchObject({
      type: 'tool_result',
      is_error: true,
    })
  })

  it('marks command_execution tool_result as error on failed status', () => {
    const item: CommandExecutionItem = {
      id: 'cmd_3',
      type: 'command_execution',
      command: 'bad',
      aggregated_output: '',
      status: 'failed',
    }
    const msgs = convertThreadEvent({ type: 'item.completed', item })
    expect(msgs).toHaveLength(2)
    expect(msgs[1]).toMatchObject({ type: 'tool_result', is_error: true })
  })

  // ── file_change ────────────────────────────────────────────────

  it('converts item.completed(file_change) → system RuntimeMessage with data', () => {
    const item = makeFileChange(
      'fc_1',
      [
        { path: 'src/a.ts', kind: 'update' },
        { path: 'src/b.ts', kind: 'add' },
      ],
      'completed',
    )
    const msgs = convertThreadEvent({ type: 'item.completed', item })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'system',
      subtype: 'file_change',
      data: {
        changes: [
          { path: 'src/a.ts', kind: 'update' },
          { path: 'src/b.ts', kind: 'add' },
        ],
        status: 'completed',
      },
    })
  })

  // ── mcp_tool_call ──────────────────────────────────────────────

  it('converts item.completed(mcp_tool_call completed) → tool_use + tool_result', () => {
    const item = makeMcpCall('mcp_1', 'github', 'search_code', { query: 'hello' }, 'completed', {
      content: [{ type: 'text' as const, text: 'found 3 results' }],
      structured_content: {},
    })
    const msgs = convertThreadEvent({ type: 'item.completed', item })
    expect(msgs).toHaveLength(2)
    expect(msgs[0]).toMatchObject({
      type: 'tool_use',
      name: 'mcp__github__search_code',
      input: { query: 'hello' },
    })
    expect(msgs[1]).toMatchObject({
      type: 'tool_result',
      content: 'found 3 results',
      is_error: false,
    })
  })

  it('marks mcp_tool_call as error on failure', () => {
    const item = makeMcpCall('mcp_2', 'db', 'query', {}, 'failed', undefined, {
      message: 'connection refused',
    })
    const msgs = convertThreadEvent({ type: 'item.completed', item })
    expect(msgs).toHaveLength(2)
    expect(msgs[1]).toMatchObject({
      type: 'tool_result',
      content: 'connection refused',
      is_error: true,
    })
  })

  // ── todo_list ──────────────────────────────────────────────────

  it('converts item.completed(todo_list) → system RuntimeMessage', () => {
    const item = makeTodoList('todo_1', [
      { text: 'Read the code', completed: true },
      { text: 'Fix the bug', completed: false },
    ])
    const msgs = convertThreadEvent({ type: 'item.completed', item })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'system',
      subtype: 'todo_list',
      data: {
        items: [
          { text: 'Read the code', completed: true },
          { text: 'Fix the bug', completed: false },
        ],
      },
    })
  })

  // ── error event ────────────────────────────────────────────────

  it('converts error event → terminated RuntimeMessage', () => {
    const event = makeThreadError('stream crashed')
    const msgs = convertThreadEvent(event)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'terminated',
      reason: 'stream crashed',
    })
  })

  // ── unknown / unsupported events ───────────────────────────────

  it('returns empty array for turn.started event (no mapping needed)', () => {
    const msgs = convertThreadEvent({ type: 'turn.started' })
    expect(msgs).toHaveLength(0)
  })

  it('returns empty array for item.started (incremental not supported)', () => {
    const msgs = convertThreadEvent({
      type: 'item.started',
      item: makeAgentMsg('msg_1', 'hi'),
    })
    expect(msgs).toHaveLength(0)
  })

  it('returns empty array for item.updated (incremental not supported)', () => {
    const msgs = convertThreadEvent({
      type: 'item.updated',
      item: makeAgentMsg('msg_1', 'hi'),
    })
    expect(msgs).toHaveLength(0)
  })

  // ── web_search ─────────────────────────────────────────────────

  it('converts item.completed(web_search) → system RuntimeMessage', () => {
    const item: WebSearchItem = {
      id: 'ws_1',
      type: 'web_search',
      query: 'TypeScript best practices',
    }
    const msgs = convertThreadEvent({ type: 'item.completed', item })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'system',
      subtype: 'web_search',
      data: { query: 'TypeScript best practices' },
    })
  })

  // ── round-trip: toSDKMessage ───────────────────────────────────

  it('produces RuntimeMessages that pass through toSDKMessage without throw', () => {
    const inputs: RuntimeMessage[] = [
      { type: 'init', session_id: 's1', model: 'codex' },
      { type: 'text', content: 'hello' },
      { type: 'thinking', content: 'hmm' },
      { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } },
      { type: 'tool_result', tool_use_id: 'tu1', content: 'ok' },
      { type: 'result', status: 'success', text: 'done', usage: {} },
      { type: 'system', subtype: 'file_change', data: {} },
      { type: 'terminated', reason: 'closed' },
    ]
    for (const msg of inputs) {
      expect(() => toSDKMessage(msg)).not.toThrow()
    }
  })
})
