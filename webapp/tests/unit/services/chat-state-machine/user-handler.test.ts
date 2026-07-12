import { describe, expect, it } from 'vitest'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { buildStateFromEvents } from '@/services/chat-state-machine/index.js'
import type { ToolUseBlock } from '@/types/chat.js'

describe('chat-state-machine: tool_result is_error extraction (V4)', () => {
  const buildMessages = (isError: boolean | undefined) =>
    [
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_w', name: 'Write', input: { file_path: '/x' } }],
        },
        parent_tool_use_id: null,
      },
      {
        type: 'user',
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

  it('isError=true when tool_result.is_error is true', () => {
    const data = buildStateFromEvents(buildMessages(true))
    const tool = data.blocks[0] as ToolUseBlock
    expect(tool.isError).toBe(true)
    expect(tool.result).toContain('Permission denied')
  })

  it('isError=false when tool_result.is_error is false', () => {
    const data = buildStateFromEvents(buildMessages(false))
    const tool = data.blocks[0] as ToolUseBlock
    expect(tool.isError).toBe(false)
  })

  it('isError=false when tool_result.is_error is undefined', () => {
    const data = buildStateFromEvents(buildMessages(undefined))
    const tool = data.blocks[0] as ToolUseBlock
    expect(tool.isError).toBe(false)
  })
})
