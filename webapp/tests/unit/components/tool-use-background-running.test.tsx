import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ToolUseBlockView } from '@/components/chat/blocks/tool-use-block-view'

const promotedBlock = {
  type: 'tool_use' as const,
  id: 'tool-promoted',
  toolName: 'Bash',
  input: '{"command":"sleep 130; echo background-done","timeout":200}',
  result:
    '[not finished] Moved to background after 120s; exit code will be available when it ends.\nOutput: /tmp/bash-jobs/x/output.log',
  isError: false,
  toolStatus: 'running' as const,
  isRunning: false,
}

describe('ToolUseBlockView promoted (background running)', () => {
  it('renders the running hint instead of a failure state', () => {
    render(<ToolUseBlockView block={promotedBlock} expanded onToggle={() => undefined} />)

    expect(screen.getByText('后台运行中，命令结束后会提示退出码')).toBeInTheDocument()
  })

  it('keeps a red failure card for a real error without the structured status', () => {
    const { container } = render(
      <ToolUseBlockView
        block={{
          type: 'tool_use',
          id: 'tool-error',
          toolName: 'Bash',
          input: '{"command":"exit 3"}',
          result: 'exit 3',
          isError: true,
          isRunning: false,
        }}
        expanded
        onToggle={() => undefined}
      />,
    )

    expect(screen.queryByText('后台运行中，命令结束后会提示退出码')).not.toBeInTheDocument()
    expect(container.innerHTML).toContain('destructive')
  })
})
