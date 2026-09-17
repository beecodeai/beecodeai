import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ToolUseBlockView } from '@/components/chat/blocks/tool-use-block-view'
import type { SessionData } from '@/services/chat-agent-data.js'
import { buildStateFromEvents } from '@/services/chat-state-machine/index.js'
import type { ToolUseBlock } from '@/types/chat'

vi.mock('sonner', () => ({ toast: { warning: vi.fn() } }))

/** DSH 工具结果信封（normalized tool_result.content 的真实形态） */
function envelope(text: string): string {
  return JSON.stringify({ content: { text, type: 'text' }, type: 'content' })
}

function buildRunCodeSession(): SessionData {
  return buildStateFromEvents([
    {
      type: 'assistant',
      _seq: 2,
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'call_1',
            name: 'run_code',
            input: { code: 'return 1', description: 'Count things' },
          },
        ],
      },
    },
    {
      type: 'user',
      _seq: 3,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_1',
            content: envelope('HELLO\nworld'),
            is_error: false,
          },
        ],
      },
    },
  ] as never)
}

function runCodeBlock(): ToolUseBlock {
  const block = buildRunCodeSession().blocks.find((b) => b.type === 'tool_use')
  if (block?.type !== 'tool_use') throw new Error('run_code block missing')
  return block
}

describe('DSH tool rendering', () => {
  it('canonicalizes run_code and unwraps the DSH result envelope through the state machine', () => {
    const block = runCodeBlock()
    expect(block.toolName).toBe('run_code')
    expect(block.result).toBe('HELLO\nworld')
  })

  it('canonicalizes DSH native lowercase tool names', () => {
    const session = buildStateFromEvents([
      {
        type: 'assistant',
        _seq: 2,
        parent_tool_use_id: null,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_2', name: 'bash', input: { command: 'ls' } }],
        },
      },
    ] as never)
    const block = session.blocks.find((b) => b.type === 'tool_use')
    expect(block && block.type === 'tool_use' && block.toolName).toBe('Bash')
  })

  it('renders the description title, code, and unwrapped output without the envelope', () => {
    const { container } = render(
      <ToolUseBlockView block={runCodeBlock()} expanded onToggle={() => undefined} />,
    )
    expect(screen.getByTestId('event-title')).toHaveTextContent('Count things')
    expect(container.textContent).toContain('return 1')
    expect(container.textContent).toContain('HELLO')
    expect(container.textContent).not.toContain('"type":"content"')
  })

  it('shows the description as the collapsed title', () => {
    render(<ToolUseBlockView block={runCodeBlock()} expanded={false} onToggle={() => undefined} />)
    expect(screen.getByTestId('event-title')).toHaveTextContent('Count things')
  })
})
