import { describe, expect, it, vi } from 'vitest'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { buildStateFromEvents } from '@/services/chat-state-machine/index.js'

vi.mock('sonner', () => ({ toast: { warning: vi.fn() } }))

describe('chat-state-machine V4: flat block model', () => {
  it('renders turn-ended as a terminal status and preserves event timestamp', () => {
    const data = buildStateFromEvents([
      { type: 'turn-ended', _seq: 7, _timestamp: 1_700_000_000_000, outcome: 'completed' },
    ] as never)
    expect(data.blocks[0]).toMatchObject({
      type: 'system',
      headline: '本轮已完成',
      occurredAt: 1_700_000_000_000,
    })
  })
  it('renders an interrupted turn-ended with the warning variant', () => {
    const data = buildStateFromEvents([
      {
        type: 'turn-ended',
        _seq: 9,
        _timestamp: 1_700_000_000_001,
        outcome: 'completed',
        interrupted: true,
      },
    ] as never)
    expect(data.blocks[0]).toMatchObject({
      type: 'system',
      headline: '本轮已中断',
      variant: 'warning',
      occurredAt: 1_700_000_000_001,
    })
  })
  it('renders subagent start and end as timeline events', () => {
    const data = buildStateFromEvents([
      { type: 'subagent-activity', _seq: 11, _timestamp: 1_700_000_000_002, active: true },
      { type: 'subagent-activity', _seq: 12, _timestamp: 1_700_000_000_003, active: false },
    ] as never)
    expect(data.blocks).toMatchObject([
      {
        type: 'system',
        headline: '后台子代理开始运行',
        variant: 'info',
        occurredAt: 1_700_000_000_002,
      },
      {
        type: 'system',
        headline: '后台子代理已结束',
        variant: 'info',
        occurredAt: 1_700_000_000_003,
      },
    ])
  })
  it('renders future event fallback as a system event', () => {
    const data = buildStateFromEvents([
      {
        type: 'system',
        subtype: 'unknown_content',
        contentType: 'future-event',
        content: '{"value":true}',
        _seq: 8,
      },
    ] as never)
    expect(data.blocks[0]).toMatchObject({
      type: 'system',
      headline: '系统事件：future-event',
      variant: 'info',
    })
  })
  it('user_prompt + assistant text → blocks in order', () => {
    const messages = [
      { type: 'user_prompt', text: 'hello' },
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        durationMs: 100,
        num_turns: 1,
        result: 'success',
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.blocks).toHaveLength(3)
    expect(data.blocks[0].type).toBe('user_message')
    expect((data.blocks[0] as { content: string }).content).toBe('hello')
    expect(data.blocks[1].type).toBe('text')
    expect((data.blocks[1] as { content: string }).content).toBe('hi')
    expect(data.blocks[2].type).toBe('system')
  })

  it('user_prompt → echo → assistant → blocks in order', () => {
    const messages = [
      { type: 'user_prompt', text: 'run tests' },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'run tests' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.blocks).toHaveLength(3)
    expect(data.blocks[0].type).toBe('user_message')
    expect((data.blocks[0] as { source: string }).source).toBe('daemon')
    expect(data.blocks[1].type).toBe('user_message')
    expect((data.blocks[1] as { source: string }).source).toBe('echo')
    expect(data.blocks[2].type).toBe('text')
  })

  it('tool_use → tool_result backfill', () => {
    const messages = [
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_x', name: 'Bash', input: { command: 'ls' } }],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_x', content: 'file.txt', is_error: false },
          ],
        },
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.blocks).toHaveLength(1)
    expect(data.blocks[0].type).toBe('tool_use')
    const tu = data.blocks[0] as { isRunning: boolean; result?: string }
    expect(tu.isRunning).toBe(false)
    expect(tu.result).toContain('file.txt')
  })

  it('system message → SystemBlock', () => {
    const messages = [
      { type: 'system', subtype: 'init', model: 'claude', cwd: '/tmp' },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.blocks).toHaveLength(1)
    expect(data.blocks[0].type).toBe('system')
    const sys = data.blocks[0] as { headline: string }
    expect(sys.headline).toContain('claude')
  })

  it('complete tool_use(Agent) → SubagentBlock → tool_result completes it', () => {
    const messages = [
      {
        type: 'assistant',
        _seq: 100,
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_agent_1',
              name: 'Agent',
              input: { description: 'researcher', prompt: 'find bugs' },
            },
          ],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        _seq: 101,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'found 3 bugs' }],
        },
        parent_tool_use_id: 'call_agent_1',
      },
      // tool_result for Agent
      {
        type: 'user',
        _seq: 200,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_agent_1',
              content: 'agentId: abc12345ef',
              is_error: false,
            },
          ],
        },
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)
    const subagent = data.blocks.find((b) => b.type === 'subagent') as
      | { status: string; blocks: { content: string }[]; agentId?: string }
      | undefined
    expect(subagent).toBeDefined()
    expect(subagent!.status).toBe('completed')
    expect(subagent!.agentId).toBe('abc12345ef')
    expect(subagent!.blocks.length).toBeGreaterThan(0)
    expect(subagent!.blocks[0].content).toBe('found 3 bugs')
  })

  it('ignores legacy stream_event deltas and renders the final assistant message', () => {
    const messages = [
      {
        type: 'stream_event',
        _seq: 1,
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      },
      {
        type: 'stream_event',
        _seq: 2,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'hello' },
        },
      },
      {
        type: 'assistant',
        _seq: 3,
        message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.blocks).toHaveLength(1)
    expect(data.blocks[0]).toMatchObject({ type: 'text', content: 'hello' })
  })

  it('task_progress updates the associated subagent without adding a system card', () => {
    const messages = [
      {
        type: 'assistant',
        _seq: 10,
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_agent_1',
              name: 'Agent',
              input: { description: 'researcher', prompt: 'find bugs' },
            },
          ],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'system',
        subtype: 'task_progress',
        _seq: 11,
        taskId: 'task_1',
        tool_use_id: 'call_agent_1',
        description: 'Reading src/services/system-prompt.ts',
        subagent_type: 'Explore',
        usage: { totalTokens: 33681, tool_uses: 7, durationMs: 14336 },
        last_tool_name: 'Read',
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.blocks).toHaveLength(2)
    expect(data.blocks[1]).toMatchObject({
      type: 'subagent',
      toolUseId: 'call_agent_1',
      progress: {
        description: 'Reading src/services/system-prompt.ts',
        toolName: 'Read',
        toolUses: 7,
        durationMs: 14336,
      },
    })
  })

  it('task_progress without a matching subagent remains visible as a system card', () => {
    const messages = [
      {
        type: 'system',
        subtype: 'task_progress',
        _seq: 12,
        taskId: 'task_1',
        tool_use_id: 'missing_agent',
        description: 'Reading src/services/system-prompt.ts',
        usage: { totalTokens: 33681, tool_uses: 7, durationMs: 14336 },
        last_tool_name: 'Read',
      },
    ] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.blocks).toHaveLength(1)
    expect(data.blocks[0]).toMatchObject({
      type: 'system',
      headline: '子代理进度 · Reading src/services/system-prompt.ts',
    })
  })

  it('unknown message type → SystemBlock fallback', () => {
    const messages = [{ type: 'unknown_type', data: 'some data' }] as unknown as SDKMessage[]

    const data = buildStateFromEvents(messages)

    expect(data.blocks).toHaveLength(1)
    expect(data.blocks[0].type).toBe('system')
  })

  it.each([
    [
      { reason: 'closed', closeCause: 'idle_timeout' },
      '运行实例因空闲已释放，后续消息会自动恢复',
      'info',
    ],
    [{ reason: 'closed', closeCause: 'interrupted' }, '运行实例已释放，后续消息会自动恢复', 'info'],
    [{ reason: 'closed' }, '运行实例已结束', 'info'],
    [
      {
        reason: 'dead',
        closeCause: 'idle_timeout',
        error: { code: 'RUNTIME_WORKER_CLOSE_FAILED', message: 'shutdown 超时' },
      },
      '运行实例异常终止 · shutdown 超时（错误码：RUNTIME_WORKER_CLOSE_FAILED）',
      'error',
    ],
    [
      { reason: 'dead', error: { code: 'RUNTIME_EXITED', message: 'process exited' } },
      '运行实例异常终止 · process exited（错误码：RUNTIME_EXITED）',
      'error',
    ],
    [
      // 失败收口把根因写进终态后，卡片直接显示根因，而不是「关闭失败」。
      {
        reason: 'dead',
        error: {
          code: 'RUNTIME_WORKER_SESSION_FAILED',
          message: 'prompt() failed: DeepSeek Harness session/prompt 超时（3000ms）',
        },
      },
      '运行实例异常终止 · prompt() failed: DeepSeek Harness session/prompt 超时（3000ms）（错误码：RUNTIME_WORKER_SESSION_FAILED）',
      'error',
    ],
    [
      {
        reason: 'dead',
        notice:
          '⚠️ 系统提醒：你的会话因「进程数接近上限」被资源熔断终止。\n- 触发指标: pidsCurrent=1022, pidsMax=1024',
      },
      '⚠️ 系统提醒：你的会话因「进程数接近上限」被资源熔断终止。',
      'warning',
    ],
  ] as const)(
    'renders Runtime terminal history without claiming the Session ended',
    (data, headline, variant) => {
      const state = buildStateFromEvents([
        { type: 'SessionTerminated', data, _seq: 99 },
      ] as unknown as SDKMessage[])

      expect(state.blocks[0]).toMatchObject({ type: 'system', headline, variant })
    },
  )

  it('renders the full circuit-breaker notice as the terminal detail', () => {
    const notice =
      '⚠️ 系统提醒：你的会话因「进程数接近上限」被资源熔断终止。\n- 触发指标: pidsCurrent=1022, pidsMax=1024\n- 持续: 25.0s'
    const state = buildStateFromEvents([
      { type: 'SessionTerminated', data: { reason: 'dead', notice }, _seq: 99 },
    ] as unknown as SDKMessage[])

    expect(state.blocks[0]).toMatchObject({
      type: 'system',
      headline: '⚠️ 系统提醒：你的会话因「进程数接近上限」被资源熔断终止。',
      variant: 'warning',
      detail: notice,
    })
  })

  it('renders exactly one Runtime terminal block per terminal event (single wire form)', () => {
    const state = buildStateFromEvents([
      { _seq: 98, type: 'SessionTerminated', data: { reason: 'closed' } },
      { _seq: 99, type: 'SessionTerminated', data: { reason: 'closed' } },
    ] as unknown as SDKMessage[])

    // daemon 只发一个终态事件名（SessionTerminated）；每个事件渲染一个块，不叠加其它形态
    expect(state.blocks.filter((block) => block.type === 'system')).toHaveLength(2)
  })
})
