/**
 * 测试 V4 — 用户消息处理（不含 Turn，不含 sendStatus）
 */

import { describe, expect, it } from 'vitest'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
import { applyEvent } from '@/services/chat-state-machine/index.js'

describe('chat-state-machine: user messages (V4)', () => {
  function makeUserMsg(text: string): SDKMessage {
    return {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
    } as unknown as SDKMessage
  }

  it('Runtime echo creates UserMessageBlock(source=echo)', () => {
    const session = createInitialSessionData('')
    const ctx = createInitialSMContext()
    applyEvent(makeUserMsg('hello'), session, ctx)

    expect(session.blocks).toHaveLength(1)
    expect(session.blocks[0].type).toBe('user_message')
    const um = session.blocks[0] as { source: string; content: string }
    expect(um.source).toBe('echo')
    expect(um.content).toBe('hello')
  })

  it('UserPrompt creates UserMessageBlock(source=daemon)', () => {
    const session = createInitialSessionData('')
    const ctx = createInitialSMContext()
    applyEvent({ type: 'user_prompt', text: 'hello' }, session, ctx)

    expect(session.blocks).toHaveLength(1)
    expect(session.blocks[0].type).toBe('user_message')
    const um = session.blocks[0] as { source: string; content: string }
    expect(um.source).toBe('daemon')
    expect(um.content).toBe('hello')
  })

  it('tool_result backfills ToolUseBlock', () => {
    const session = createInitialSessionData('')
    const ctx = createInitialSMContext()

    // Create a tool_use first
    ctx.toolUseIdMap.set('call_123', 'tu-1')
    session.blocks.push({
      type: 'tool_use',
      id: 'tu-1',
      toolUseId: 'call_123',
      toolName: 'Bash',
      input: '{}',
      isRunning: true,
    })

    const toolResultMsg = {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_123', content: 'ok', is_error: false }],
      },
      parent_tool_use_id: null,
    } as unknown as SDKMessage
    applyEvent(toolResultMsg, session, ctx)

    expect(session.blocks).toHaveLength(1)
    const tu = session.blocks[0] as { isRunning: boolean; result?: string }
    expect(tu.isRunning).toBe(false)
    expect(tu.result).toContain('ok')
  })
})
