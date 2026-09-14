import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ToolUseBlockView } from '@/components/chat/blocks/tool-use-block-view'

describe('ToolUseBlockView duration', () => {
  it('keeps elapsed duration visible after the tool completes', () => {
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
    expect(screen.getByText('12s')).toBeInTheDocument()
  })
})
