import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ToolUseBlockView } from '@/components/chat/blocks/tool-use-block-view'

describe('ToolUseBlockView duration', () => {
  it('does not reserve an empty metadata slot without a duration or image', () => {
    render(
      <ToolUseBlockView
        block={{
          type: 'tool_use',
          id: 'tool-running',
          toolName: 'Bash',
          input: '{"command":"pwd"}',
          isRunning: true,
        }}
        expanded={false}
        onToggle={() => undefined}
      />,
    )
    expect(screen.queryByTestId('event-metadata')).not.toBeInTheDocument()
  })

  it('does not render elapsed duration after the tool completes', () => {
    render(
      <ToolUseBlockView
        block={{
          type: 'tool_use',
          id: 'tool-1',
          toolName: 'Bash',
          input: '{"command":"pwd"}',
          isRunning: false,
          elapsedSeconds: 12,
        }}
        expanded={false}
        onToggle={() => undefined}
      />,
    )
    expect(screen.queryByText('12s')).not.toBeInTheDocument()
  })
})
