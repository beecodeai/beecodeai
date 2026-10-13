import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { WorkflowSheet } from '@/components/tasks/workflow-sheet.js'

/**
 * jsdom 不执行 CSS 动画：真实 Drawer 关闭后内容不卸载，Radix 的 close-auto-focus
 * 不会触发。这里用最小 Drawer mock 暴露该合同，验证 WorkflowSheet 确实把
 * 「关闭后回焦」交给调用方（TaskInputBar 用它把焦点交还输入框）。
 * 真实浏览器行为由真机/浏览器验收覆盖。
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
  DrawerHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DrawerTitle: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DrawerDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

describe('WorkflowSheet 关闭回焦', () => {
  it('Drawer 触发 close-auto-focus 时调用 onAfterClose，把焦点交还输入框', () => {
    const onAfterClose = vi.fn()
    render(
      <WorkflowSheet
        open
        currentStage="discussing"
        privilegedMode={false}
        canEnterPrivileged={false}
        selectedAction={null}
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onAfterClose={onAfterClose}
      />,
    )

    fireEvent.click(screen.getByTestId('drawer-close-auto-focus'))

    expect(onAfterClose).toHaveBeenCalledOnce()
  })

  it('未提供 onAfterClose 时关闭不抛错', () => {
    render(
      <WorkflowSheet
        open
        currentStage="discussing"
        privilegedMode={false}
        canEnterPrivileged={false}
        selectedAction={null}
        onClose={vi.fn()}
        onSelect={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('drawer-close-auto-focus'))
  })
})
