import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { WorkflowSheet } from '@/components/tasks/workflow-sheet.js'

/**
 * 关闭后要把焦点交还编辑器（TaskInputBar 靠它让 Ctrl/⌘+Enter 继续可用）。
 * jsdom 里拿不到真实 Modal 的关闭路径，这里用最小替身暴露 onCloseAutoFocus，
 * 验证 WorkflowSheet 确实接管了焦点回收；真实焦点行为由浏览器验收覆盖。
 */
vi.mock('@/components/ui/modal', () => ({
  Modal: ({
    children,
    onCloseAutoFocus,
  }: {
    children: ReactNode
    onCloseAutoFocus?: (event: Event) => void
  }) => (
    <div>
      <button
        type="button"
        data-testid="modal-close-auto-focus"
        onClick={() => onCloseAutoFocus?.({ preventDefault: () => {} } as unknown as Event)}
      />
      {children}
    </div>
  ),
}))

const baseProps = {
  open: true,
  currentStage: 'discussing' as const,
  privilegedMode: false,
  canUseOwnerActions: false,
  selectedAction: null,
  onClose: vi.fn(),
  onSelect: vi.fn(),
}

describe('WorkflowSheet 关闭回焦', () => {
  it('关闭回焦时调用 onAfterClose，把焦点交还输入框', () => {
    const onAfterClose = vi.fn()
    render(<WorkflowSheet {...baseProps} onAfterClose={onAfterClose} />)

    fireEvent.click(screen.getByTestId('modal-close-auto-focus'))

    expect(onAfterClose).toHaveBeenCalledOnce()
  })

  it('未提供 onAfterClose 时关闭回焦不抛错', () => {
    render(<WorkflowSheet {...baseProps} />)

    fireEvent.click(screen.getByTestId('modal-close-auto-focus'))
  })
})
