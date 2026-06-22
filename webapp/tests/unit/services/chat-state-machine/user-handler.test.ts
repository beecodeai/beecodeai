import { describe, expect, it } from 'vitest'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { buildStateFromEvents } from '@/services/chat-state-machine/index.js'
import type { ToolUseBlock } from '@/types/chat.js'

describe('chat-state-machine: tool_result is_error extraction', () => {
  const buildMessages = (isError: boolean | undefined) =>
    [
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        message: { role: 'user', content: [{ type: 'text', text: 'write a file' }] },
        parent_tool_use_id: null,
      },
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_w',
              name: 'Write',
              input: { file_path: '/src/app.ts', content: 'const x = 1' },
            },
          ],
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
            {
              type: 'tool_result',
              tool_use_id: 'toolu_w',
              content: isError === true ? 'Permission denied' : 'ok',
              is_error: isError,
            },
          ],
        },
        parent_tool_use_id: null,
      },
    ] as unknown as SDKMessage[]

  it('sets isError=true when tool_result.is_error is true', () => {
    const data = buildStateFromEvents(buildMessages(true))
    const tool = data.turns[0].assistantResponse?.blocks[0] as ToolUseBlock
    expect(tool.isError).toBe(true)
    expect(tool.result).toBe('Permission denied')
  })

  it('sets isError=false when tool_result.is_error is false', () => {
    const data = buildStateFromEvents(buildMessages(false))
    const tool = data.turns[0].assistantResponse?.blocks[0] as ToolUseBlock
    expect(tool.isError).toBe(false)
    expect(tool.result).toBe('ok')
  })

  it('sets isError=false when tool_result.is_error is undefined (missing field)', () => {
    const data = buildStateFromEvents(buildMessages(undefined))
    const tool = data.turns[0].assistantResponse?.blocks[0] as ToolUseBlock
    expect(tool.isError).toBe(false)
    expect(tool.result).toBe('ok')
  })
})
