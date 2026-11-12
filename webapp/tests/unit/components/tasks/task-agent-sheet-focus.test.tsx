import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { TaskAgentSheet } from '@/components/tasks/task-agent-sheet.js'

/**
 * jsdom 不执行抽屉动画，真实 Drawer 关闭后内容不卸载，Radix 的 close-auto-focus 不会触发。
 * 这里用最小 Drawer mock 暴露该合同：TaskAgentSheet 必须把 onAfterClose 挂在
 * close-auto-focus 上，而不是 vaul 的 onAnimationEnd（行内选择关闭不触发后者）。
 */
vi.mock('@/components/ui/drawer.js', () => ({
  Drawer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DrawerContent: ({
    children,
    onCloseAutoFocus,
  }: {
    children: ReactNode
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void
  }) => (
    <div>
      <button
        type="button"
        data-testid="drawer-close-auto-focus"
        onClick={() => onCloseAutoFocus?.({ preventDefault: () => {} })}
      />
      {children}
    </div>
  ),
  DrawerTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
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

function renderSheet(onAfterClose: () => void) {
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
  it('Drawer 触发 close-auto-focus 时调用 onAfterClose，把焦点交还输入框', () => {
    const onAfterClose = vi.fn()
    renderSheet(onAfterClose)

    fireEvent.click(screen.getByTestId('drawer-close-auto-focus'))

    expect(onAfterClose).toHaveBeenCalledOnce()
  })

  it('未提供 onAfterClose 时关闭不抛错', () => {
    render(
      <TaskAgentSheet
        open
        task={task as unknown as SheetProps['task']}
        agents={agents as unknown as SheetProps['agents']}
        pendingChanges={[]}
        mentionedAgentIds={[]}
        onClose={vi.fn()}
        onMention={vi.fn()}
        onToggleChange={vi.fn()}
        onToggleMentionedRole={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('drawer-close-auto-focus'))
  })
})
