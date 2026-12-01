import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ToolUseBlockView } from '@/components/chat/blocks/tool-use-block-view'
import type { SessionData } from '@/services/chat-agent-data.js'
import { buildStateFromEvents } from '@/services/chat-state-machine/index.js'
import type { ToolUseBlock } from '@/types/chat'

vi.mock('sonner', () => ({ toast: { warning: vi.fn() } }))

interface ToolCallFixture {
  name: string
  input: Record<string, unknown>
  result: string
}

/** 用真实会话消息的形态（assistant tool_use + user tool_result）构建状态。 */
function buildToolUseSession(fixture: ToolCallFixture): SessionData {
  return buildStateFromEvents([
    {
      type: 'assistant',
      _seq: 2,
      parent_tool_use_id: null,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_1', name: fixture.name, input: fixture.input }],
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
            content: fixture.result,
            is_error: false,
          },
        ],
      },
    },
  ] as never)
}

function toolUseBlock(fixture: ToolCallFixture): ToolUseBlock {
  const block = buildToolUseSession(fixture).blocks.find((item) => item.type === 'tool_use')
  if (block?.type !== 'tool_use') throw new Error('tool_use block missing')
  return block
}

describe('pi file tool rendering', () => {
  it('renders the pi read path and file content', () => {
    const fixture = {
      name: 'read',
      input: { path: '/home/ubuntu/project/docs/plan.md' },
      result: '# 计划\n\n第一步：读代码',
    }
    const block = toolUseBlock(fixture)
    expect(block.toolName).toBe('Read')

    const { container } = render(
      <ToolUseBlockView block={block} expanded onToggle={() => undefined} />,
    )
    expect(screen.getByTestId('event-title')).toHaveTextContent('/home/ubuntu/project/docs/plan.md')
    expect(container.textContent).toContain('第一步：读代码')
  })

  it('renders the pi write path and content', () => {
    const fixture = {
      name: 'write',
      input: { path: '/home/ubuntu/project/src/answer.ts', content: 'const answer = 42\n' },
      result: 'Successfully wrote to /home/ubuntu/project/src/answer.ts',
    }
    const block = toolUseBlock(fixture)
    expect(block.toolName).toBe('Write')

    const { container } = render(
      <ToolUseBlockView block={block} expanded onToggle={() => undefined} />,
    )
    expect(screen.getByTestId('event-title')).toHaveTextContent('answer.ts')
    expect(container.textContent).toContain('const answer = 42')
  })

  it('renders a pi codemode script with its output instead of the JSON fallback', () => {
    const fixture = {
      name: 'codemode',
      input: {
        code: 'const r = await tools.bash({ command: "ls" })\ntext(r.output)',
      },
      result: 'Script completed\nWall time 0.1 seconds\nOutput:\nREADME.md\nsrc',
    }
    const block = toolUseBlock(fixture)
    expect(block.toolName).toBe('codemode')

    const { container } = render(
      <ToolUseBlockView block={block} expanded onToggle={() => undefined} />,
    )
    expect(screen.getByTestId('event-title')).toHaveTextContent('const r = await tools.bash')
    expect(container.textContent).toContain('codemode.js')
    expect(container.textContent).toContain('const r = await tools.bash')
    expect(container.textContent).toContain('Script completed')
    expect(container.textContent).not.toContain('参数')
  })

  it('renders every diff of a multi-edit pi call', () => {
    const fixture = {
      name: 'edit',
      input: {
        path: '/home/ubuntu/project/src/config.ts',
        edits: [
          { oldText: 'const oldA = 1', newText: 'const newA = 2' },
          { oldText: 'const oldB = 3', newText: 'const newB = 4' },
        ],
      },
      result: 'Edited /home/ubuntu/project/src/config.ts',
    }
    const block = toolUseBlock(fixture)
    expect(block.toolName).toBe('Edit')

    const { container } = render(
      <ToolUseBlockView block={block} expanded onToggle={() => undefined} />,
    )
    expect(screen.getByTestId('event-title')).toHaveTextContent('config.ts')
    expect(container.textContent).toContain('-const oldA = 1')
    expect(container.textContent).toContain('+const newA = 2')
    expect(container.textContent).toContain('-const oldB = 3')
    expect(container.textContent).toContain('+const newB = 4')
  })
})
