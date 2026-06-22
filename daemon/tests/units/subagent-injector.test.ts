/**
 * subagent-injector 单测
 *
 * 测试 injectSubagentMessages 的注入逻辑：
 * - 无 subagent 的会话 → 原样返回
 * - 有 subagent → 注入 subagent 内部消息（设 parent_tool_use_id），不合成 system 消息
 * - 多个 subagent → 按时间戳排序关联
 * - listSubagents 失败 → 不阻塞，返回原始消息
 * - 空会话 → 原样返回
 * - getSubagentMessages 失败 → 跳过失败的 subagent，不阻塞
 * - 不合成 task_started / task_notification（前端从 tool_use(Agent) 推断）
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mock SDK functions before importing the module under test
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  listSubagents: vi.fn(),
  getSubagentMessages: vi.fn(),
}))

import { getSubagentMessages, listSubagents } from '@anthropic-ai/claude-agent-sdk'
import { injectSubagentMessages } from '../../src/session/subagent-injector'

const mockedListSubagents = vi.mocked(listSubagents)
const mockedGetSubagentMessages = vi.mocked(getSubagentMessages)

// ---------------------------------------------------------------------------
// Helpers: construct test fixtures
// ---------------------------------------------------------------------------

/** Create a SessionMessage-like object for main session */
function makeMainMsg(overrides: {
  type: 'user' | 'assistant' | 'system'
  uuid: string
  timestamp: string
  message: unknown
  parent_tool_use_id?: string | null
}): Record<string, unknown> {
  return {
    type: overrides.type,
    uuid: overrides.uuid,
    session_id: 'test-session-1',
    message: overrides.message,
    parent_tool_use_id: overrides.parent_tool_use_id ?? null,
    timestamp: overrides.timestamp,
  }
}

/** Create a tool_use(Agent) assistant message */
function makeAgentToolUseMsg(opts: {
  uuid: string
  timestamp: string
  toolUseId: string
  description: string
  prompt: string
  subagentType: string
}): Record<string, unknown> {
  return makeMainMsg({
    type: 'assistant',
    uuid: opts.uuid,
    timestamp: opts.timestamp,
    message: {
      id: `msg-${opts.uuid}`,
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      content: [
        {
          type: 'tool_use',
          id: opts.toolUseId,
          name: 'Agent',
          input: {
            description: opts.description,
            prompt: opts.prompt,
            subagent_type: opts.subagentType,
          },
        },
      ],
      usage: { input_tokens: 100, output_tokens: 50 },
    },
  })
}

/** Create a tool_result user message (main session receives subagent result) */
function makeToolResultMsg(opts: {
  uuid: string
  timestamp: string
  toolUseId: string
  resultText: string
}): Record<string, unknown> {
  return makeMainMsg({
    type: 'user',
    uuid: opts.uuid,
    timestamp: opts.timestamp,
    message: {
      role: 'user',
      content: [
        {
          tool_use_id: opts.toolUseId,
          type: 'tool_result',
          content: [{ type: 'text', text: opts.resultText }],
        },
      ],
    },
  })
}

/** Create a subagent SessionMessage (from getSubagentMessages) */
function makeSubagentMsg(opts: {
  type: 'user' | 'assistant'
  uuid: string
  timestamp: string
  message: unknown
}): Record<string, unknown> {
  return {
    type: opts.type,
    uuid: opts.uuid,
    session_id: 'test-session-1',
    message: opts.message,
    // SDK always returns parent_tool_use_id: null for stored subagent messages
    parent_tool_use_id: null,
    timestamp: opts.timestamp,
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('injectSubagentMessages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns original messages when no tool_use(Agent) blocks exist', async () => {
    const messages = [
      makeMainMsg({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      }),
      makeMainMsg({
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          id: 'msg-1',
          type: 'message',
          role: 'assistant',
          model: 'test',
          content: [{ type: 'text', text: 'Hi there' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      }),
    ]

    const result = await injectSubagentMessages('test-session-1', messages)

    expect(result).toEqual(messages)
    // Should not call SDK when no Agent blocks
    expect(mockedListSubagents).not.toHaveBeenCalled()
  })

  it('returns empty array unchanged', async () => {
    const result = await injectSubagentMessages('test-session-1', [])
    expect(result).toEqual([])
  })

  it('injects subagent messages with parent_tool_use_id for a single Agent tool_use', async () => {
    const toolUseId = 'call_abc123'
    const agentId = 'agent-xyz-001'

    const messages = [
      // User sends prompt
      makeMainMsg({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Check the README' }] },
      }),
      // Assistant thinking
      makeMainMsg({
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          id: 'msg-1',
          type: 'message',
          role: 'assistant',
          model: 'test',
          content: [{ type: 'thinking', thinking: 'I should use Explore agent' }],
          usage: { input_tokens: 100, output_tokens: 20 },
        },
      }),
      // Agent tool_use
      makeAgentToolUseMsg({
        uuid: 'a2',
        timestamp: '2026-01-01T00:00:02.000Z',
        toolUseId,
        description: 'Check README',
        prompt: 'Read the README.md file',
        subagentType: 'Explore',
      }),
      // Tool result back to main session
      makeToolResultMsg({
        uuid: 'u2',
        timestamp: '2026-01-01T00:00:10.000Z',
        toolUseId,
        resultText: 'The project is called beecodeai',
      }),
      // Final response
      makeMainMsg({
        type: 'assistant',
        uuid: 'a3',
        timestamp: '2026-01-01T00:00:11.000Z',
        message: {
          id: 'msg-2',
          type: 'message',
          role: 'assistant',
          model: 'test',
          content: [{ type: 'text', text: 'Project name is beecodeai' }],
          usage: { input_tokens: 200, output_tokens: 30 },
        },
      }),
    ]

    // SDK returns one subagent
    mockedListSubagents.mockResolvedValueOnce([agentId])
    mockedGetSubagentMessages.mockResolvedValueOnce([
      // Subagent thinking
      makeSubagentMsg({
        type: 'assistant',
        uuid: 'sub-a1',
        timestamp: '2026-01-01T00:00:03.000Z',
        message: {
          id: 'msg-sub-1',
          type: 'message',
          role: 'assistant',
          model: 'test',
          content: [{ type: 'thinking', thinking: 'Looking for README' }],
          usage: { input_tokens: 50, output_tokens: 10 },
        },
      }),
      // Subagent tool_use(Read)
      makeSubagentMsg({
        type: 'assistant',
        uuid: 'sub-a2',
        timestamp: '2026-01-01T00:00:04.000Z',
        message: {
          id: 'msg-sub-1',
          type: 'message',
          role: 'assistant',
          model: 'test',
          content: [
            {
              type: 'tool_use',
              id: 'call-read-1',
              name: 'Read',
              input: { file_path: '/project/README.md' },
            },
          ],
          usage: { input_tokens: 50, output_tokens: 10 },
        },
      }),
      // Subagent tool_result
      makeSubagentMsg({
        type: 'user',
        uuid: 'sub-u1',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: {
          role: 'user',
          content: [
            {
              tool_use_id: 'call-read-1',
              type: 'tool_result',
              content: '1\t# beecodeai\n2\tAwesome project',
            },
          ],
        },
      }),
      // Subagent text response
      makeSubagentMsg({
        type: 'assistant',
        uuid: 'sub-a3',
        timestamp: '2026-01-01T00:00:06.000Z',
        message: {
          id: 'msg-sub-2',
          type: 'message',
          role: 'assistant',
          model: 'test',
          content: [{ type: 'text', text: 'The project is called beecodeai' }],
          usage: { input_tokens: 100, output_tokens: 20 },
          stop_reason: 'end_turn',
        },
      }),
    ])

    const result = await injectSubagentMessages('test-session-1', messages)

    // Should have: u1, a1, a2(tool_use:Agent), sub-a1, sub-a2, sub-u1, sub-a3, u2(tool_result), a3
    // No synthesized task_started or task_notification
    expect(result.length).toBe(9)

    // First 3 messages unchanged
    expect(result[0]).toEqual(messages[0]) // u1
    expect(result[1]).toEqual(messages[1]) // a1 (thinking)
    expect(result[2]).toEqual(messages[2]) // a2 (Agent tool_use)

    // Subagent messages injected after Agent tool_use, with parent_tool_use_id set
    const subMsg1 = result[3] as Record<string, unknown>
    expect(subMsg1.uuid).toBe('sub-a1')
    expect(subMsg1.parent_tool_use_id).toBe(toolUseId)

    const subMsg2 = result[4] as Record<string, unknown>
    expect(subMsg2.uuid).toBe('sub-a2')
    expect(subMsg2.parent_tool_use_id).toBe(toolUseId)

    const subMsg3 = result[5] as Record<string, unknown>
    expect(subMsg3.uuid).toBe('sub-u1')
    expect(subMsg3.parent_tool_use_id).toBe(toolUseId)

    const subMsg4 = result[6] as Record<string, unknown>
    expect(subMsg4.uuid).toBe('sub-a3')
    expect(subMsg4.parent_tool_use_id).toBe(toolUseId)

    // No synthesized system messages
    const systemMsgs = result.filter((m) => (m as Record<string, unknown>).type === 'system')
    expect(systemMsgs.length).toBe(0)

    // Tool result and final response unchanged
    expect(result[7]).toEqual(messages[3]) // tool_result
    expect(result[8]).toEqual(messages[4]) // final response

    // SDK called correctly
    expect(mockedListSubagents).toHaveBeenCalledWith('test-session-1', {})
    expect(mockedGetSubagentMessages).toHaveBeenCalledWith('test-session-1', agentId, {})
  })

  it('handles multiple Agent tool_use blocks associating subagents in order', async () => {
    const toolUseId1 = 'call-agent-1'
    const toolUseId2 = 'call-agent-2'
    const agentId1 = 'agent-001'
    const agentId2 = 'agent-002'

    const messages = [
      makeMainMsg({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Do two things' }] },
      }),
      // First Agent
      makeAgentToolUseMsg({
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        toolUseId: toolUseId1,
        description: 'Task 1',
        prompt: 'Do task 1',
        subagentType: 'Explore',
      }),
      makeToolResultMsg({
        uuid: 'u2',
        timestamp: '2026-01-01T00:00:05.000Z',
        toolUseId: toolUseId1,
        resultText: 'Task 1 done',
      }),
      // Second Agent
      makeAgentToolUseMsg({
        uuid: 'a2',
        timestamp: '2026-01-01T00:00:06.000Z',
        toolUseId: toolUseId2,
        description: 'Task 2',
        prompt: 'Do task 2',
        subagentType: 'general-purpose',
      }),
      makeToolResultMsg({
        uuid: 'u3',
        timestamp: '2026-01-01T00:00:10.000Z',
        toolUseId: toolUseId2,
        resultText: 'Task 2 done',
      }),
    ]

    mockedListSubagents.mockResolvedValueOnce([agentId1, agentId2])
    mockedGetSubagentMessages
      .mockResolvedValueOnce([
        makeSubagentMsg({
          type: 'assistant',
          uuid: 'sub1-a1',
          timestamp: '2026-01-01T00:00:02.000Z',
          message: {
            id: 'msg-s1',
            type: 'message',
            role: 'assistant',
            model: 'test',
            content: [{ type: 'text', text: 'Task 1 result' }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      ])
      .mockResolvedValueOnce([
        makeSubagentMsg({
          type: 'assistant',
          uuid: 'sub2-a1',
          timestamp: '2026-01-01T00:00:07.000Z',
          message: {
            id: 'msg-s2',
            type: 'message',
            role: 'assistant',
            model: 'test',
            content: [{ type: 'text', text: 'Task 2 result' }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      ])

    const result = await injectSubagentMessages('test-session-1', messages)

    // Find messages by parent_tool_use_id
    const agent1Msgs = result.filter(
      (m) => (m as Record<string, unknown>).parent_tool_use_id === toolUseId1,
    )
    const agent2Msgs = result.filter(
      (m) => (m as Record<string, unknown>).parent_tool_use_id === toolUseId2,
    )

    // Agent 1's subagent message has correct parent
    expect(agent1Msgs.length).toBe(1)
    expect((agent1Msgs[0] as Record<string, unknown>).uuid).toBe('sub1-a1')

    // Agent 2's subagent message has correct parent
    expect(agent2Msgs.length).toBe(1)
    expect((agent2Msgs[0] as Record<string, unknown>).uuid).toBe('sub2-a1')

    // No synthesized system messages
    const systemMsgs = result.filter((m) => (m as Record<string, unknown>).type === 'system')
    expect(systemMsgs.length).toBe(0)

    // Total: 5 original + 2 subagent = 7
    expect(result.length).toBe(7)
  })

  it('returns original messages when listSubagents fails', async () => {
    const messages = [
      makeMainMsg({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      }),
      makeAgentToolUseMsg({
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        toolUseId: 'call-err-1',
        description: 'Test',
        prompt: 'Test prompt',
        subagentType: 'Explore',
      }),
    ]

    mockedListSubagents.mockRejectedValueOnce(new Error('SDK error'))

    const result = await injectSubagentMessages('test-session-1', messages)

    // Original messages returned unchanged (no injection, no crash)
    expect(result).toEqual(messages)
  })

  it('skips subagent when getSubagentMessages fails but still injects others', async () => {
    const toolUseId1 = 'call-ok-1'
    const toolUseId2 = 'call-fail-1'
    const agentId1 = 'agent-ok'
    const agentId2 = 'agent-fail'

    const messages = [
      makeAgentToolUseMsg({
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        toolUseId: toolUseId1,
        description: 'Task OK',
        prompt: 'Do OK task',
        subagentType: 'Explore',
      }),
      makeToolResultMsg({
        uuid: 'u1',
        timestamp: '2026-01-01T00:00:05.000Z',
        toolUseId: toolUseId1,
        resultText: 'OK result',
      }),
      makeAgentToolUseMsg({
        uuid: 'a2',
        timestamp: '2026-01-01T00:00:06.000Z',
        toolUseId: toolUseId2,
        description: 'Task Fail',
        prompt: 'Do fail task',
        subagentType: 'general-purpose',
      }),
      makeToolResultMsg({
        uuid: 'u2',
        timestamp: '2026-01-01T00:00:10.000Z',
        toolUseId: toolUseId2,
        resultText: 'Fail result',
      }),
    ]

    mockedListSubagents.mockResolvedValueOnce([agentId1, agentId2])
    mockedGetSubagentMessages
      .mockResolvedValueOnce([
        makeSubagentMsg({
          type: 'assistant',
          uuid: 'sub-ok-1',
          timestamp: '2026-01-01T00:00:02.000Z',
          message: {
            id: 'msg-ok',
            type: 'message',
            role: 'assistant',
            model: 'test',
            content: [{ type: 'text', text: 'OK' }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      ])
      .mockRejectedValueOnce(new Error('subagent read failed'))

    const result = await injectSubagentMessages('test-session-1', messages)

    // Agent 1's subagent injected
    const agent1Msgs = result.filter(
      (m) => (m as Record<string, unknown>).parent_tool_use_id === toolUseId1,
    )
    expect(agent1Msgs.length).toBe(1)

    // Agent 2's subagent NOT injected (failed)
    const agent2Msgs = result.filter(
      (m) => (m as Record<string, unknown>).parent_tool_use_id === toolUseId2,
    )
    expect(agent2Msgs.length).toBe(0)

    // No synthesized system messages
    const systemMsgs = result.filter((m) => (m as Record<string, unknown>).type === 'system')
    expect(systemMsgs.length).toBe(0)

    // Total: 4 original + 1 subagent (ok) = 5
    expect(result.length).toBe(5)
  })

  it('passes dir option to SDK calls', async () => {
    const messages = [
      makeAgentToolUseMsg({
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        toolUseId: 'call-dir-1',
        description: 'Test',
        prompt: 'Test prompt',
        subagentType: 'Explore',
      }),
    ]

    mockedListSubagents.mockResolvedValueOnce([])
    const result = await injectSubagentMessages('test-session-1', messages, { dir: '/project' })

    expect(mockedListSubagents).toHaveBeenCalledWith('test-session-1', { dir: '/project' })
    // No subagents found, so messages returned as-is
    expect(result).toEqual(messages)
  })

  it('does not inject when more Agent blocks than subagent IDs', async () => {
    const toolUseId1 = 'call-x1'
    const toolUseId2 = 'call-x2'

    const messages = [
      makeAgentToolUseMsg({
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        toolUseId: toolUseId1,
        description: 'Task 1',
        prompt: 'Do task 1',
        subagentType: 'Explore',
      }),
      makeAgentToolUseMsg({
        uuid: 'a2',
        timestamp: '2026-01-01T00:00:02.000Z',
        toolUseId: toolUseId2,
        description: 'Task 2',
        prompt: 'Do task 2',
        subagentType: 'Explore',
      }),
    ]

    // Only 1 subagent for 2 Agent blocks
    mockedListSubagents.mockResolvedValueOnce(['agent-only-1'])
    mockedGetSubagentMessages.mockResolvedValueOnce([
      makeSubagentMsg({
        type: 'assistant',
        uuid: 'sub-1',
        timestamp: '2026-01-01T00:00:03.000Z',
        message: {
          id: 'msg-s',
          type: 'message',
          role: 'assistant',
          model: 'test',
          content: [{ type: 'text', text: 'Result' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      }),
    ])

    const result = await injectSubagentMessages('test-session-1', messages)

    // Only one getSubagentMessages call (for the single agentId)
    expect(mockedGetSubagentMessages).toHaveBeenCalledTimes(1)

    // Only first Agent gets subagent messages
    const agent1Msgs = result.filter(
      (m) => (m as Record<string, unknown>).parent_tool_use_id === toolUseId1,
    )
    expect(agent1Msgs.length).toBe(1) // sub-1

    const agent2Msgs = result.filter(
      (m) => (m as Record<string, unknown>).parent_tool_use_id === toolUseId2,
    )
    expect(agent2Msgs.length).toBe(0) // no subagent data

    // No synthesized system messages
    const systemMsgs = result.filter((m) => (m as Record<string, unknown>).type === 'system')
    expect(systemMsgs.length).toBe(0)

    // Total: 2 original + 1 subagent = 3
    expect(result.length).toBe(3)
  })

  it('correctly associates subagents when listSubagents returns them out of order', async () => {
    const toolUseId1 = 'call-agent-first'
    const toolUseId2 = 'call-agent-second'
    // Simulate: listSubagents returns [agent-002, agent-001] (reversed!)
    const agentId1 = 'agent-001'
    const agentId2 = 'agent-002'

    const messages = [
      makeMainMsg({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Do two things' }] },
      }),
      // First Agent tool_use (timestamp 00:01)
      makeAgentToolUseMsg({
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        toolUseId: toolUseId1,
        description: 'Task A',
        prompt: 'Do task A',
        subagentType: 'Explore',
      }),
      makeToolResultMsg({
        uuid: 'u2',
        timestamp: '2026-01-01T00:00:05.000Z',
        toolUseId: toolUseId1,
        resultText: 'Task A done',
      }),
      // Second Agent tool_use (timestamp 00:06)
      makeAgentToolUseMsg({
        uuid: 'a2',
        timestamp: '2026-01-01T00:00:06.000Z',
        toolUseId: toolUseId2,
        description: 'Task B',
        prompt: 'Do task B',
        subagentType: 'general-purpose',
      }),
      makeToolResultMsg({
        uuid: 'u3',
        timestamp: '2026-01-01T00:00:10.000Z',
        toolUseId: toolUseId2,
        resultText: 'Task B done',
      }),
    ]

    // listSubagents returns REVERSED order!
    mockedListSubagents.mockResolvedValueOnce([agentId2, agentId1])

    // agent-001's messages have timestamp 00:02 (right after tool_use at 00:01)
    // agent-002's messages have timestamp 00:07 (right after tool_use at 00:06)
    mockedGetSubagentMessages
      .mockResolvedValueOnce([
        // This is agent-002's data (first in reversed list)
        makeSubagentMsg({
          type: 'assistant',
          uuid: 'sub-agent2-msg',
          timestamp: '2026-01-01T00:00:07.000Z',
          message: {
            id: 'msg-agent2',
            type: 'message',
            role: 'assistant',
            model: 'test',
            content: [{ type: 'text', text: 'Task B result' }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      ])
      .mockResolvedValueOnce([
        // This is agent-001's data (second in reversed list)
        makeSubagentMsg({
          type: 'assistant',
          uuid: 'sub-agent1-msg',
          timestamp: '2026-01-01T00:00:02.000Z',
          message: {
            id: 'msg-agent1',
            type: 'message',
            role: 'assistant',
            model: 'test',
            content: [{ type: 'text', text: 'Task A result' }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      ])

    const result = await injectSubagentMessages('test-session-1', messages)

    // Agent 1 (tool_use at 00:01) should be associated with agent-001 (earliest msg at 00:02)
    const agent1Msgs = result.filter(
      (m) => (m as Record<string, unknown>).parent_tool_use_id === toolUseId1,
    )
    expect(agent1Msgs.length).toBe(1)
    expect((agent1Msgs[0] as Record<string, unknown>).uuid).toBe('sub-agent1-msg')

    // Agent 2 (tool_use at 00:06) should be associated with agent-002 (earliest msg at 00:07)
    const agent2Msgs = result.filter(
      (m) => (m as Record<string, unknown>).parent_tool_use_id === toolUseId2,
    )
    expect(agent2Msgs.length).toBe(1)
    expect((agent2Msgs[0] as Record<string, unknown>).uuid).toBe('sub-agent2-msg')

    // No synthesized system messages
    const systemMsgs = result.filter((m) => (m as Record<string, unknown>).type === 'system')
    expect(systemMsgs.length).toBe(0)
  })

  it('does not modify original messages when injecting', async () => {
    const toolUseId = 'call-immutable-1'
    const agentId = 'agent-immutable'

    const messages = [
      makeAgentToolUseMsg({
        uuid: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        toolUseId,
        description: 'Test',
        prompt: 'Test prompt',
        subagentType: 'Explore',
      }),
      makeToolResultMsg({
        uuid: 'u1',
        timestamp: '2026-01-01T00:00:05.000Z',
        toolUseId,
        resultText: 'Result',
      }),
    ]

    mockedListSubagents.mockResolvedValueOnce([agentId])
    mockedGetSubagentMessages.mockResolvedValueOnce([
      makeSubagentMsg({
        type: 'assistant',
        uuid: 'sub-a1',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: {
          id: 'msg-sub',
          type: 'message',
          role: 'assistant',
          model: 'test',
          content: [{ type: 'text', text: 'Sub result' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      }),
    ])

    const result = await injectSubagentMessages('test-session-1', messages)

    // Original messages should not be mutated
    expect(messages[0].parent_tool_use_id).toBeNull()
    expect(messages[1].parent_tool_use_id).toBeNull()

    // Injected subagent message has parent_tool_use_id set
    const subMsg = result[1] as Record<string, unknown>
    expect(subMsg.parent_tool_use_id).toBe(toolUseId)
  })
})
