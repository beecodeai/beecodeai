import { describe, expect, it, vi } from 'vitest'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import {
  applyEvent,
  buildStateFromEvents,
  createInitialSessionData,
  createInitialSMContext,
} from '@/services/chat-state-machine/index.js'
import type { SubagentBlock, TextBlock, ToolUseBlock } from '@/types/chat.js'

vi.mock('sonner', () => ({ toast: { warning: vi.fn() } }))

describe('chat-state-machine: TC-01 simple conversation (no tools)', () => {
  it('groups one user + one assistant + result into a single complete turn', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'r1',
        session_id: 's1',
        duration_ms: 100,
        duration_api_ms: 80,
        is_error: false,
        num_turns: 1,
        result: 'success',
        stop_reason: 'end_turn',
        total_cost_usd: 0.001,
        usage: {},
        modelUsage: {},
        permission_denials: [],
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.turns).toHaveLength(1)
    expect(data.turns[0].userInput?.text).toBe('hello')
    expect(data.turns[0].assistantResponse?.blocks).toHaveLength(1)
    expect((data.turns[0].assistantResponse?.blocks[0] as TextBlock).content).toBe('hi')
    expect(data.turns[0].assistantResponse?.status).toBe('complete')
  })
})

describe('chat-state-machine: TC-02 tool call flow (core scenario)', () => {
  it('keeps thinking/tool_use/text in one turn and backfills tool_result', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'list files' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Thinking...' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a2',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'bash', input: { cmd: 'ls' } }],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'user',
        uuid: 'u2',
        session_id: 's1',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file.txt' }],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a3',
        session_id: 's1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Found file.txt' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'r1',
        session_id: 's1',
        duration_ms: 200,
        duration_api_ms: 150,
        is_error: false,
        num_turns: 1,
        result: 'success',
        stop_reason: 'end_turn',
        total_cost_usd: 0.002,
        usage: {},
        modelUsage: {},
        permission_denials: [],
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.turns).toHaveLength(1)
    const turn = data.turns[0]
    expect(turn.userInput?.text).toBe('list files')
    expect(turn.assistantResponse?.blocks).toHaveLength(3)
    expect(turn.assistantResponse?.blocks[0].type).toBe('thinking')
    expect(turn.assistantResponse?.blocks[1].type).toBe('tool_use')
    expect((turn.assistantResponse?.blocks[1] as ToolUseBlock).result).toBe('file.txt')
    expect((turn.assistantResponse?.blocks[1] as ToolUseBlock).isRunning).toBe(false)
    expect(turn.assistantResponse?.blocks[2].type).toBe('text')
    expect(turn.assistantResponse?.status).toBe('complete')
  })
})

describe('chat-state-machine: TC-03 streaming (incremental output)', () => {
  it('creates block on start, accumulates on delta, clears map on stop', async () => {
    const { applyEvent, createInitialSessionData, createInitialSMContext } = await import(
      '@/services/chat-state-machine/index.js'
    )
    const session = createInitialSessionData('')
    const ctx = createInitialSMContext()

    applyEvent(
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      } as unknown as SDKMessage,
      session,
      ctx,
    )
    expect(session.turns).toHaveLength(1)

    applyEvent(
      {
        type: 'stream_event',
        uuid: 'se1',
        session_id: 's1',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        parent_tool_use_id: null,
      } as unknown as SDKMessage,
      session,
      ctx,
    )
    expect(session.turns[0].assistantResponse?.blocks).toHaveLength(1)
    expect(session.turns[0].assistantResponse?.blocks[0].type).toBe('text')

    applyEvent(
      {
        type: 'stream_event',
        uuid: 'se2',
        session_id: 's1',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Hello' },
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage,
      session,
      ctx,
    )
    expect((session.turns[0].assistantResponse?.blocks[0] as TextBlock).content).toBe('Hello')

    applyEvent(
      {
        type: 'stream_event',
        uuid: 'se3',
        session_id: 's1',
        event: { type: 'content_block_stop', index: 0 },
        parent_tool_use_id: null,
      } as unknown as SDKMessage,
      session,
      ctx,
    )
    expect(ctx.activeBlockMap.has(0)).toBe(false)
  })
})

describe('chat-state-machine: TC-04 orphan assistant (no user input)', () => {
  it('creates a turn without userInput', () => {
    const messages = [
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Welcome!' }] },
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns).toHaveLength(1)
    expect(data.turns[0].userInput).toBeUndefined()
    expect((data.turns[0].assistantResponse?.blocks[0] as TextBlock).content).toBe('Welcome!')
  })
})

describe('chat-state-machine: TC-05 consecutive user inputs (no AI reply)', () => {
  it('creates one turn per user text', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'user',
        uuid: 'u2',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'second' }] },
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns).toHaveLength(2)
    expect(data.turns[0].userInput?.text).toBe('first')
    expect(data.turns[0].assistantResponse).toBeUndefined()
    expect(data.turns[1].userInput?.text).toBe('second')
  })
})

describe('chat-state-machine: TC-05b interrupt marker user message', () => {
  it('v4.2: 跳过 SDK 注入的 [Request interrupted by user] 标记，不新建 turn', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: '请数到 30' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        message: { role: 'assistant', content: [{ type: 'text', text: '1\n2\n3' }] },
        parent_tool_use_id: null,
      },
      // interrupt 注入的标记 user 消息 —— 不应新建 turn
      {
        type: 'user',
        uuid: 'u2',
        session_id: 's1',
        message: {
          role: 'user',
          content: [{ type: 'text', text: '[Request interrupted by user]' }],
        },
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns).toHaveLength(1)
    expect(data.turns[0].userInput?.text).toBe('请数到 30')
  })
})

describe('chat-state-machine: TC-05c user message with string content', () => {
  it('v4.2: SDK transcript 首条 user 消息 content 为 string 时归一化为 text block', () => {
    // SDK 持久化 transcript 时首条 user 消息常以纯字符串形式写盘；
    // loadHistory 回放须能据此重建首个 turn 的 userInput（集成测试 #9 回归点）。
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: '一句话回答：history-fixture' },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns).toHaveLength(1)
    expect(data.turns[0].userInput?.text).toBe('一句话回答：history-fixture')
  })
})

describe('chat-state-machine: TC-06 multiple tool_use and tool_result', () => {
  it('backfills each tool_use by its tool_use_id', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'do A and B' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_A', name: 'bash', input: { cmd: 'A' } }],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a2',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_B', name: 'bash', input: { cmd: 'B' } }],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'user',
        uuid: 'u2',
        session_id: 's1',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_A', content: 'result A' },
            { type: 'tool_result', tool_use_id: 'toolu_B', content: 'result B' },
          ],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a3',
        session_id: 's1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'r1',
        session_id: 's1',
        duration_ms: 200,
        duration_api_ms: 150,
        is_error: false,
        num_turns: 1,
        result: 'success',
        stop_reason: 'end_turn',
        total_cost_usd: 0.002,
        usage: {},
        modelUsage: {},
        permission_denials: [],
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns).toHaveLength(1)
    const blocks = data.turns[0].assistantResponse?.blocks
    expect(blocks).toHaveLength(3)
    expect((blocks?.[0] as ToolUseBlock).result).toBe('result A')
    expect((blocks?.[1] as ToolUseBlock).result).toBe('result B')
  })
})

describe('chat-state-machine: TC-09 tool_progress updates elapsedSeconds', () => {
  it('updates the running tool_use block with elapsed_time_seconds', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'run' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_X', name: 'bash', input: { cmd: 'sleep 5' } }],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'tool_progress',
        uuid: 'tp1',
        session_id: 's1',
        tool_use_id: 'toolu_X',
        tool_name: 'bash',
        parent_tool_use_id: null,
        elapsed_time_seconds: 3,
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    const blocks = data.turns[0].assistantResponse?.blocks
    expect(blocks).toHaveLength(1)
    expect(blocks?.[0].type).toBe('tool_use')
    expect((blocks?.[0] as ToolUseBlock).elapsedSeconds).toBe(3)
    expect((blocks?.[0] as ToolUseBlock).isRunning).toBe(true)
  })
})

describe('chat-state-machine: TC-10 rate_limit_event shows toast warning', () => {
  it('does not update statusText (toast is used instead)', () => {
    const session = createInitialSessionData('')
    const ctx = createInitialSMContext()
    applyEvent(
      {
        type: 'rate_limit_event',
        uuid: 're1',
        session_id: 's1',
        rate_limit_info: {
          resets_at: 1234567890,
          retry_after_seconds: 60,
          message: 'Rate limited',
        },
      } as unknown as SDKMessage,
      session,
      ctx,
    )
    // statusText is no longer updated for rate_limit; toast.warning() is called instead
    expect(session.statusText).toBeNull()
  })
})

describe('chat-state-machine: TC-11 prompt_suggestion updates suggestedPrompt', () => {
  it('sets suggestedPrompt to the suggestion string', () => {
    const session = createInitialSessionData('')
    const ctx = createInitialSMContext()
    applyEvent(
      {
        type: 'prompt_suggestion',
        uuid: 'ps1',
        session_id: 's1',
        suggestion: 'Try running ls',
      } as unknown as SDKMessage,
      session,
      ctx,
    )
    expect(session.suggestedPrompt).toBe('Try running ls')
  })
})

describe('chat-state-machine: TC-07 subagent task', () => {
  it('creates SubagentBlock from tool_use(Agent) and completes on tool_result', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'help me' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_agent_1',
              name: 'Agent',
              input: { description: 'Analyzing...', prompt: 'analyze this' },
            },
          ],
        },
      },
      // subagent user message with parent_tool_use_id — routes to buffer then into SubagentBlock
      {
        type: 'user',
        uuid: 'u2',
        session_id: 's1',
        parent_tool_use_id: 'call_agent_1',
        message: { role: 'user', content: [{ type: 'text', text: 'analyze this' }] },
      },
      // tool_result completes the SubagentBlock
      {
        type: 'user',
        uuid: 'u3',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_agent_1',
              content: [
                { type: 'text', text: 'Analysis done' },
                {
                  type: 'text',
                  text: "agentId: abc123 (use SendMessage with to: 'abc123' to continue this agent)",
                },
              ],
            },
          ],
        },
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    const blocks = data.turns[0].assistantResponse?.blocks
    expect(blocks).toHaveLength(2) // ToolUseBlock + SubagentBlock
    expect(blocks?.[0].type).toBe('tool_use')
    expect(blocks?.[1].type).toBe('subagent')
    const subagent = blocks?.[1] as SubagentBlock
    expect(subagent.toolUseId).toBe('call_agent_1')
    expect(subagent.description).toBe('Analyzing...')
    expect(subagent.status).toBe('completed')
    expect(subagent.summary).toBe('Analyzing...')
    expect(subagent.agentId).toBe('abc123')
    // subagent user message should be in blocks
    expect(subagent.blocks).toHaveLength(1)
    expect(subagent.blocks[0].type).toBe('text')
  })

  it('task_started/task_progress/task_notification are now no-ops', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'system',
        subtype: 'task_started',
        uuid: 'st1',
        session_id: 's1',
        task_id: 'task_1',
        description: 'Analyzing...',
      },
      {
        type: 'system',
        subtype: 'task_progress',
        uuid: 'st2',
        session_id: 's1',
        task_id: 'task_1',
        description: 'Working...',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        uuid: 'st3',
        session_id: 's1',
        task_id: 'task_1',
        status: 'completed',
        summary: 'Done',
        output_file: '',
        usage: { total_tokens: 100, tool_uses: 2, duration_ms: 5000 },
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    // No SubagentBlock should be created — these events are now ignored
    // No assistantResponse is created because no assistant message arrived
    expect(data.turns[0].assistantResponse).toBeUndefined()
  })

  it('marks SubagentBlock as failed when tool_result has is_error=true', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'do something' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_agent_2',
              name: 'Agent',
              input: { description: 'Failing task', prompt: 'fail' },
            },
          ],
        },
      },
      // tool_result with is_error=true
      {
        type: 'user',
        uuid: 'u2',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_agent_2',
              is_error: true,
              content: [
                {
                  type: 'text',
                  text: "agentId: deadbeef (use SendMessage with to: 'deadbeef' to continue this agent)",
                },
              ],
            },
          ],
        },
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    const blocks = data.turns[0].assistantResponse?.blocks
    expect(blocks).toHaveLength(2) // ToolUseBlock + SubagentBlock
    const subagent = blocks?.[1] as SubagentBlock
    expect(subagent.type).toBe('subagent')
    expect(subagent.status).toBe('failed')
    expect(subagent.agentId).toBe('deadbeef')
  })
})

describe('chat-state-machine: TC-08 error handling', () => {
  it('success + is_error:true → shows API error block (Claude SDK badkey/badmodel)', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'test' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'r1',
        session_id: 's1',
        is_error: true,
        result: 'API Error: 400 status code (no body)',
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns[0].assistantResponse?.status).toBe('error')
    const blocks = data.turns[0].assistantResponse?.blocks ?? []
    const hasError = blocks.some(
      (b) => b.type === 'text' && (b as { content?: string }).content?.includes('API Error'),
    )
    expect(hasError).toBe(true)
  })

  it('success + terminal_reason=aborted_streaming → shows [已中断] (Codex/OpenCode interrupt)', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'test' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'r1',
        session_id: 's1',
        is_error: false,
        result: 'Turn interrupted',
        terminal_reason: 'aborted_streaming',
        // daemon interrupted 类型映射 → success + aborted_streaming
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns[0].assistantResponse?.status).toBe('complete')
    const blocks = data.turns[0].assistantResponse?.blocks ?? []
    const hasInterrupted = blocks.some(
      (b) => b.type === 'text' && (b as { content?: string }).content?.includes('[已中断]'),
    )
    expect(hasInterrupted).toBe(true)
  })

  it('error_during_execution without abort terminal_reason → shows error block', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'test' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'error_during_execution',
        uuid: 'r1',
        session_id: 's1',
        duration_ms: 100,
        duration_api_ms: 80,
        is_error: true,
        num_turns: 1,
        stop_reason: null,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        permission_denials: [],
        errors: ['API timeout'],
        // 无 terminal_reason → daemon 注入的错误，显示错误文本
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns[0].assistantResponse?.status).toBe('error')
    const blocks = data.turns[0].assistantResponse?.blocks ?? []
    const hasError = blocks.some(
      (b) => b.type === 'text' && (b as { content?: string }).content?.includes('API timeout'),
    )
    expect(hasError).toBe(true)
  })

  it('error_during_execution with aborted_streaming → marks turn as complete with [已中断] block', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'test' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'error_during_execution',
        uuid: 'r1',
        session_id: 's1',
        duration_ms: 100,
        duration_api_ms: 80,
        is_error: true,
        num_turns: 1,
        stop_reason: null,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        permission_denials: [],
        errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'],
        terminal_reason: 'aborted_streaming',
        // Claude SDK 中断：即使 errors 非空，terminal_reason 判为中断
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns[0].assistantResponse?.status).toBe('complete')
    const blocks = data.turns[0].assistantResponse?.blocks ?? []
    const hasInterrupted = blocks.some(
      (b) => b.type === 'text' && (b as { content?: string }).content?.includes('[已中断]'),
    )
    expect(hasInterrupted).toBe(true)
  })
})

// 回归测试：复现 docs/discuss-20260520-chat-turn-grouping-bug.md 中描述的问题序列
// 原 bug：[user, assistant1(thinking+tool_use), tool_result_user, assistant2(thinking+text)]
// 被错误分成 3 个 turn（assistant2 成为 orphan turn），导致 UI 出现多个 StatsBar。
// 新状态机应正确合并为 1 个 turn，包含 [thinking, tool_use(with result), thinking, text]。
describe('chat-state-machine: regression — turn grouping bug (2026-05-20)', () => {
  it('merges thinking+tool_use+thinking+text into ONE turn (not 3)', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u0',
        session_id: 's1',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'list files in current directory' }],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Plan: use bash to list files' },
            { type: 'tool_use', id: 'toolu_ls', name: 'bash', input: { cmd: 'ls' } },
          ],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_ls', content: 'a.txt\nb.txt' }],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a2',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Two files found' },
            { type: 'text', text: 'Found: a.txt, b.txt' },
          ],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'r1',
        session_id: 's1',
        duration_ms: 200,
        duration_api_ms: 150,
        is_error: false,
        num_turns: 1,
        result: 'success',
        stop_reason: 'end_turn',
        total_cost_usd: 0.002,
        usage: {},
        modelUsage: {},
        permission_denials: [],
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    // 关键断言：1 个 turn（不是 3 个）
    expect(data.turns).toHaveLength(1)
    const turn = data.turns[0]
    expect(turn.userInput?.text).toBe('list files in current directory')

    // 所有 4 个 block 在同一个 assistantResponse 中
    const blocks = turn.assistantResponse?.blocks
    expect(blocks).toHaveLength(4)
    expect(blocks?.[0].type).toBe('thinking')
    expect(blocks?.[1].type).toBe('tool_use')
    expect((blocks?.[1] as ToolUseBlock).result).toBe('a.txt\nb.txt')
    expect((blocks?.[1] as ToolUseBlock).isRunning).toBe(false)
    expect(blocks?.[2].type).toBe('thinking')
    expect(blocks?.[3].type).toBe('text')

    expect(turn.assistantResponse?.status).toBe('complete')
  })
})

// S1: subagent 内部消息（parent_tool_use_id != null）必须与主 turn 隔离。
// 主 agent 调用 task() 工具触发子代理后，子代理的 user/assistant/stream_event 都会
// 通过同一 WebSocket 通道送达，必须基于 parent_tool_use_id 过滤，否则主 turn 会
// 出现来自子代理的 block，UI 会错乱。
describe('chat-state-machine: S1 subagent isolation', () => {
  it('does not push subagent assistant block into the main turn', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'do task' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_task', name: 'task', input: { prompt: 'go' } }],
        },
        parent_tool_use_id: null,
      },
      // Subagent assistant — must NOT enter main turn
      {
        type: 'assistant',
        uuid: 'a2',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'subagent internal thought' }],
        },
        parent_tool_use_id: 'toolu_task',
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.turns).toHaveLength(1)
    const blocks = data.turns[0].assistantResponse?.blocks
    expect(blocks).toHaveLength(1)
    expect(blocks?.[0].type).toBe('tool_use')
  })

  it('does not create a new turn from a subagent user message', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      },
      // Subagent user with text — should NOT spawn a new main turn
      {
        type: 'user',
        uuid: 'u2',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'subagent prompt' }] },
        parent_tool_use_id: 'toolu_task',
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns).toHaveLength(1)
    expect(data.turns[0].userInput?.text).toBe('hi')
  })

  it('does not push subagent stream_event blocks into the main turn', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'stream_event',
        uuid: 'se1',
        session_id: 's1',
        parent_tool_use_id: 'toolu_task',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        },
      },
      {
        type: 'stream_event',
        uuid: 'se2',
        session_id: 's1',
        parent_tool_use_id: 'toolu_task',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'subagent partial' },
        },
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns).toHaveLength(1)
    // No assistantResponse should have been created by the subagent stream
    expect(data.turns[0].assistantResponse).toBeUndefined()
  })
})

// S2: stream_event 流式增量与最终 assistant snapshot 双源问题。
// Claude SDK 在启用 includePartialMessages 时先发增量 stream_event，流结束后再发
// 一条完整的 assistant snapshot（同一 message.id）。状态机必须依据 message.id
// 去重，否则同样的内容会被 push 两次。
describe('chat-state-machine: S2 stream + final snapshot dedup', () => {
  it('skips assistant snapshot whose message.id was already streamed', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      },
      // message_start carries the message.id
      {
        type: 'stream_event',
        uuid: 'se0',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'message_start',
          message: {
            id: 'msg_abc',
            role: 'assistant',
            content: [],
            type: 'message',
            model: 'x',
            stop_reason: null,
            stop_sequence: null,
            usage: {},
          },
        },
      },
      {
        type: 'stream_event',
        uuid: 'se1',
        session_id: 's1',
        parent_tool_use_id: null,
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        type: 'stream_event',
        uuid: 'se2',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'hello' },
        },
      },
      {
        type: 'stream_event',
        uuid: 'se3',
        session_id: 's1',
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 0 },
      },
      // Final snapshot — same message.id; should be skipped
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        parent_tool_use_id: null,
        message: { id: 'msg_abc', role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    expect(data.turns).toHaveLength(1)
    const blocks = data.turns[0].assistantResponse?.blocks
    expect(blocks).toHaveLength(1)
    expect((blocks?.[0] as TextBlock).content).toBe('hello')
  })

  it('still pushes an assistant snapshot whose message.id was never streamed', () => {
    // Fallback path: client did not enable includePartialMessages, only snapshot arrives.
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          id: 'msg_xyz',
          role: 'assistant',
          content: [{ type: 'text', text: 'snapshot only' }],
        },
      },
    ] as unknown as SDKMessage[]
    const data = buildStateFromEvents(messages)
    expect(data.turns[0].assistantResponse?.blocks).toHaveLength(1)
  })
})

// M1: 同一 index 收到重复 content_block_start 时必须保留旧 block，否则 partial 文本会丢失。
describe('chat-state-machine: M1 duplicate content_block_start on same index', () => {
  it('keeps the original block when a duplicate start arrives at the same index', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'stream_event',
        uuid: 'se1',
        session_id: 's1',
        parent_tool_use_id: null,
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        type: 'stream_event',
        uuid: 'se2',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'first' },
        },
      },
      // Duplicate start at the same index — must NOT discard the original
      {
        type: 'stream_event',
        uuid: 'se3',
        session_id: 's1',
        parent_tool_use_id: null,
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        type: 'stream_event',
        uuid: 'se4',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: ' more' },
        },
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    const blocks = data.turns[0].assistantResponse?.blocks
    expect(blocks).toHaveLength(1)
    expect((blocks?.[0] as TextBlock).content).toBe('first more')
  })
})

// M2: tool_use 流式 input 在 content_block_stop 时应尝试 JSON.parse + pretty-print
// 与 buildContentBlock 输出格式保持一致；解析失败时保留原 string，不破坏内容。
describe('chat-state-machine: M2 tool_use input JSON formalization on content_block_stop', () => {
  it('pretty-prints tool_use input when the partial JSON is valid', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'do' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'stream_event',
        uuid: 'se1',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'bash' },
        },
      },
      {
        type: 'stream_event',
        uuid: 'se2',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"cmd":' },
        },
      },
      {
        type: 'stream_event',
        uuid: 'se3',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '"ls"}' },
        },
      },
      {
        type: 'stream_event',
        uuid: 'se4',
        session_id: 's1',
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 0 },
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    const tool = data.turns[0].assistantResponse?.blocks[0] as ToolUseBlock
    expect(tool.type).toBe('tool_use')
    expect(JSON.parse(tool.input)).toEqual({ cmd: 'ls' })
    // Pretty-printed (2-space indent), matching buildContentBlock behaviour
    expect(tool.input).toBe(JSON.stringify({ cmd: 'ls' }, null, 2))
  })

  it('keeps the raw partial string when JSON parsing fails', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'do' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'stream_event',
        uuid: 'se1',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_2', name: 'bash' },
        },
      },
      {
        type: 'stream_event',
        uuid: 'se2',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"cmd":"l' },
        },
      },
      // Stream truncated mid-string — content_block_stop with an unparseable input
      {
        type: 'stream_event',
        uuid: 'se3',
        session_id: 's1',
        parent_tool_use_id: null,
        event: { type: 'content_block_stop', index: 0 },
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    const tool = data.turns[0].assistantResponse?.blocks[0] as ToolUseBlock
    expect(tool.input).toBe('{"cmd":"l')
  })
})

// M4: result success 不应创建空 assistantResponse；只在已有 AR 时标记完成。
describe('chat-state-machine: M4 result success without prior assistant content', () => {
  it('does not create an empty assistantResponse when no assistant content arrived', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'noop' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'r1',
        session_id: 's1',
        duration_ms: 50,
        duration_api_ms: 30,
        is_error: false,
        num_turns: 1,
        result: 'noop',
        stop_reason: 'end_turn',
        total_cost_usd: 0.0001,
        usage: {},
        modelUsage: {},
        permission_denials: [],
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    expect(data.turns).toHaveLength(1)
    expect(data.turns[0].assistantResponse).toBeUndefined()
  })

  it('marks existing assistantResponse as complete on success', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'ok' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'ack' }] },
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'r1',
        session_id: 's1',
        duration_ms: 50,
        duration_api_ms: 30,
        is_error: false,
        num_turns: 1,
        result: 'ack',
        stop_reason: 'end_turn',
        total_cost_usd: 0.0001,
        usage: {},
        modelUsage: {},
        permission_denials: [],
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    expect(data.turns[0].assistantResponse?.status).toBe('complete')
  })
})

// M5: 完整 assistant 消息到达后应清空 activeBlockMap，避免迟到的 delta 写入旧 block。
describe('chat-state-machine: M5 assistant snapshot clears activeBlockMap', () => {
  it('ignores a content_block_delta that arrives after a full assistant snapshot', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'stream_event',
        uuid: 'se1',
        session_id: 's1',
        parent_tool_use_id: null,
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      },
      {
        type: 'stream_event',
        uuid: 'se2',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'streamed' },
        },
      },
      // Snapshot for a different message.id (so dedup does not apply) — closes the stream era.
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        parent_tool_use_id: null,
        message: { id: 'msg_other', role: 'assistant', content: [{ type: 'text', text: 'snap' }] },
      },
      // Late delta on index 0 — must NOT be appended to the streamed block.
      {
        type: 'stream_event',
        uuid: 'se3',
        session_id: 's1',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'LATE' },
        },
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    const blocks = data.turns[0].assistantResponse?.blocks as TextBlock[]
    expect(blocks[0].content).toBe('streamed')
  })
})

// M7: task_started/task_updated/task_progress/task_notification are now no-ops
// (SubagentBlock is driven by tool_use(Agent) → tool_result)
describe('chat-state-machine: M7 task_updated/task_started are no-ops', () => {
  it('task_started/task_updated produce no blocks', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'system',
        subtype: 'task_started',
        uuid: 'sys1',
        session_id: 's1',
        task_id: 't1',
        description: 'task',
        parent_tool_use_id: null,
      },
      {
        type: 'system',
        subtype: 'task_updated',
        uuid: 'sys2',
        session_id: 's1',
        task_id: 't1',
        patch: { status: 'cancelled' },
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    // No assistantResponse created because no assistant message arrived
    expect(data.turns[0].assistantResponse).toBeUndefined()
  })
})

// M8: task_progress/task_notification are now no-ops (SubagentBlock driven by tool_use(Agent))
describe('chat-state-machine: M8 task_progress/task_notification are no-ops', () => {
  it('task_started/task_progress produce no blocks', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'system',
        subtype: 'task_started',
        uuid: 'sys1',
        session_id: 's1',
        task_id: 't1',
        description: 'task',
        parent_tool_use_id: null,
      },
      {
        type: 'system',
        subtype: 'task_progress',
        uuid: 'sys2',
        session_id: 's1',
        task_id: 't1',
        summary: 'progressing',
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    // No assistantResponse created because no assistant message arrived
    expect(data.turns[0].assistantResponse).toBeUndefined()
  })
})

// M6: 同一 tool_use_id 多次 tool_result 应保留最新结果（明确的覆盖语义）。
describe('chat-state-machine: M6 multiple tool_result for same tool_use_id', () => {
  it('overwrites the previous result when the same tool_use_id is reported twice', () => {
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'go' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_x', name: 'bash', input: { cmd: 'ls' } }],
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'first' }],
        },
      },
      {
        type: 'user',
        uuid: 'u3',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'second' }],
        },
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    const tool = data.turns[0].assistantResponse?.blocks[0] as ToolUseBlock
    expect(tool.result).toBe('second')
    expect(tool.isRunning).toBe(false)
  })
})

// 历史回放：用户消息在无 result 消息时正确创建新 turn
describe('chat-state-machine: history replay without result messages', () => {
  it('does NOT merge genuine user text input into assistant when no active assistant', () => {
    const messages = [
      // 用户发送第一条消息（无前序 assistant）
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'r1',
        session_id: 's1',
        duration_ms: 100,
        duration_api_ms: 80,
        is_error: false,
        num_turns: 1,
        result: 'success',
        stop_reason: 'end_turn',
        total_cost_usd: 0.001,
        usage: {},
        modelUsage: {},
        permission_denials: [],
      },
      // 第二轮：用户发新消息（turn 已 complete，无 streaming assistant）
      {
        type: 'user',
        uuid: 'u2',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: '继续' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a2',
        session_id: 's1',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
      },
      {
        type: 'result',
        subtype: 'success',
        uuid: 'r2',
        session_id: 's1',
        duration_ms: 100,
        duration_api_ms: 80,
        is_error: false,
        num_turns: 2,
        result: 'success',
        stop_reason: 'end_turn',
        total_cost_usd: 0.001,
        usage: {},
        modelUsage: {},
        permission_denials: [],
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    // 应该有 2 个 turn（每轮用户输入都是独立 turn）
    expect(data.turns).toHaveLength(2)
    expect(data.turns[0].userInput?.text).toBe('hello')
    expect(data.turns[1].userInput?.text).toBe('继续')
  })

  it('history replay: user message creates new turn even without result messages', () => {
    // 模拟历史回放场景：SDK 的 getSessionMessages 不返回 result 消息
    // 关键：当当前 turn 已有 userInput 时，新的 user 消息必须创建新 turn
    const messages = [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: '帮我写代码' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: '好的，我来写...' }] },
      },
      // 注意：没有 result 消息！assistantResponse.status 仍然是 'streaming'
      // 第二轮用户消息到达
      {
        type: 'user',
        uuid: 'u2',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: '改成 Python' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a2',
        session_id: 's1',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: '已改成 Python' }] },
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    // 应该有 2 个 turn
    expect(data.turns).toHaveLength(2)

    // 第一个 turn：用户输入 "帮我写代码"
    expect(data.turns[0].userInput?.text).toBe('帮我写代码')

    // 第二个 turn：用户输入 "改成 Python"（必须是 userInput，不能是 assistantResponse 的 block）
    expect(data.turns[1].userInput?.text).toBe('改成 Python')
  })
})

// api_retry: toast 应包含具体错误信息（error 类型、HTTP 状态码、重试次数）
describe('chat-state-machine: api_retry toast with error details', () => {
  it('shows error type and status code in toast message', async () => {
    const { toast } = await import('sonner')
    const mockWarning = vi.mocked(toast.warning)

    const session = createInitialSessionData('')
    const ctx = createInitialSMContext()

    mockWarning.mockClear()
    applyEvent(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 2,
        max_retries: 3,
        retry_delay_ms: 5000,
        error_status: 529,
        error: 'server_error',
        uuid: 'ar1',
        session_id: 's1',
      } as unknown as SDKMessage,
      session,
      ctx,
    )

    expect(mockWarning).toHaveBeenCalledOnce()
    const msg = mockWarning.mock.calls[0][0] as string
    expect(msg).toContain('API 重试')
    expect(msg).toContain('2/3')
    expect(msg).toContain('服务端错误')
    expect(msg).toContain('HTTP 529')
  })

  it('falls back gracefully when only error type is available', async () => {
    const { toast } = await import('sonner')
    const mockWarning = vi.mocked(toast.warning)

    const session = createInitialSessionData('')
    const ctx = createInitialSMContext()

    mockWarning.mockClear()
    applyEvent(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 1000,
        error_status: null,
        error: 'rate_limit',
        uuid: 'ar2',
        session_id: 's1',
      } as unknown as SDKMessage,
      session,
      ctx,
    )

    expect(mockWarning).toHaveBeenCalledOnce()
    const msg = mockWarning.mock.calls[0][0] as string
    expect(msg).toContain('API 重试')
    expect(msg).toContain('1/3')
    expect(msg).toContain('频率限制')
    expect(msg).not.toContain('HTTP')
  })

  it('uses raw error value when label is unknown', async () => {
    const { toast } = await import('sonner')
    const mockWarning = vi.mocked(toast.warning)

    const session = createInitialSessionData('')
    const ctx = createInitialSMContext()

    mockWarning.mockClear()
    applyEvent(
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 1,
        retry_delay_ms: 0,
        error_status: 500,
        error: 'unknown',
        uuid: 'ar3',
        session_id: 's1',
      } as unknown as SDKMessage,
      session,
      ctx,
    )

    expect(mockWarning).toHaveBeenCalledOnce()
    const msg = mockWarning.mock.calls[0][0] as string
    expect(msg).toContain('API 重试')
    expect(msg).toContain('unknown')
    expect(msg).toContain('HTTP 500')
  })
})
