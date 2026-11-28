import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'

/**
 * 关闭后焦点交还编辑器（桌面回焦、手机不回焦），由 PickerModal 的 onCloseAutoFocus 透传。
 * jsdom 里 Radix 不会真的触发 unmount 焦点，这里用最小替身暴露该钩子，只验接线。
 */
vi.mock('@/hooks/use-media-query', () => ({ useIsDesktop: () => true }))

const preventDefault = vi.fn()
vi.mock('@/components/picker-modal', () => ({
  PickerModal: ({
    children,
    content,
    onCloseAutoFocus,
  }: {
    children?: ReactNode
    content?: ReactNode
    onCloseAutoFocus?: (event: Event) => void
  }) => (
    <div>
      <button
        type="button"
        data-testid="picker-close-auto-focus"
        onClick={() => onCloseAutoFocus?.({ preventDefault } as unknown as Event)}
      />
      {content ?? children}
    </div>
  ),
}))

const task = {
  id: 7,
  status: 'open' as const,
  agentIds: [1],
  pausedAgentIds: [],
  executorAgentId: 1,
  reviewerAgentId: 2,
}
const agents = [
  {
    id: 1,
    computerId: 11,
    name: 'Alpha',
    providerId: null,
    builtinModel: '',
    modelId: null,
    modelApi: 'anthropic.messages' as const,
    reasoningEffort: null,
    description: '',
    runtimeType: '',
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
]

type SheetProps = Parameters<typeof TaskAgentSheet>[0]

function renderSheet(onAfterClose?: () => void) {
  return render(
    <TaskAgentSheet
      open
      task={task as unknown as SheetProps['task']}
      agents={agents as unknown as SheetProps['agents']}
      pendingChanges={[]}
      mentionedAgentIds={[]}
      onClose={vi.fn()}
      onAfterClose={onAfterClose}
      onMention={vi.fn()}
      onToggleChange={vi.fn()}
      onToggleMentionedRole={vi.fn()}
    />,
  )
}

describe('TaskAgentSheet 关闭回焦', () => {
  it('关闭回焦时阻止默认并调用 onAfterClose，把焦点交还输入框', () => {
    const onAfterClose = vi.fn()
    renderSheet(onAfterClose)

    fireEvent.click(screen.getByTestId('picker-close-auto-focus'))

    expect(preventDefault).toHaveBeenCalled()
    expect(onAfterClose).toHaveBeenCalledOnce()
  })

  it('未提供 onAfterClose 时关闭回焦不抛错', () => {
    renderSheet()
    fireEvent.click(screen.getByTestId('picker-close-auto-focus'))
  })
})
