import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskInputQuickActions } from '@/components/tasks/task-input-quick-actions.js'

const { toastInfo } = vi.hoisted(() => ({ toastInfo: vi.fn() }))

vi.mock('sonner', () => ({
  toast: { info: toastInfo },
}))

const baseProps = {
  isRecurring: false,
  sessionsLoaded: true,
  hasSessions: true,
  isClosed: false,
  triggering: false,
  sending: false,
  closing: false,
  reopening: false,
  selectedWorkflowAction: null,
  onOpenAgents: vi.fn(),
  onOpenWorkflow: vi.fn(),
  onCloseTask: vi.fn(),
  onReopenTask: vi.fn(),
}

describe('Task close hold interaction', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('treats release before feedback threshold as a click instruction', () => {
    const onCloseHoldStateChange = vi.fn()
    render(<TaskInputQuickActions {...baseProps} onCloseHoldStateChange={onCloseHoldStateChange} />)

    const button = screen.getByRole('button', { name: '长按关闭任务' })
    expect(fireEvent.pointerDown(button, { button: 0, pointerId: 1 })).toBe(false)
    act(() => vi.advanceTimersByTime(399))
    fireEvent.pointerUp(button, { pointerId: 1 })

    expect(baseProps.onCloseTask).not.toHaveBeenCalled()
    expect(toastInfo).toHaveBeenCalledWith('长按关闭任务')
    expect(onCloseHoldStateChange).not.toHaveBeenCalledWith('holding')
  })

  it('shows hold feedback after 400ms and closes once after 1200ms total', async () => {
    const onCloseHoldStateChange = vi.fn()
    const pendingClose = new Promise<void>(() => undefined)
    const onCloseTask = vi.fn(() => pendingClose)
    render(
      <TaskInputQuickActions
        {...baseProps}
        onCloseTask={onCloseTask}
        onCloseHoldStateChange={onCloseHoldStateChange}
      />,
    )

    const button = screen.getByRole('button', { name: '长按关闭任务' })
    fireEvent.pointerDown(button, { button: 0, pointerId: 2 })
    act(() => vi.advanceTimersByTime(400))

    expect(onCloseHoldStateChange).toHaveBeenCalledWith('holding')
    expect(button).toHaveTextContent('按住关闭')
    expect(button).toHaveClass('text-[#DC3545]')
    expect(button.className).not.toContain('shadow-[inset_')
    expect(onCloseTask).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(800)
      await Promise.resolve()
    })
    expect(onCloseTask).toHaveBeenCalledOnce()
    expect(onCloseHoldStateChange).toHaveBeenLastCalledWith('submitting')

    act(() => vi.advanceTimersByTime(1200))
    expect(onCloseTask).toHaveBeenCalledOnce()
  })

  it('shows a restore icon on the reopen action', () => {
    render(<TaskInputQuickActions {...baseProps} isClosed />)

    const button = screen.getByRole('button', { name: '重新打开' })
    expect(button.querySelector('svg')).toBeInTheDocument()
  })

  it('cancels without closing when released after feedback starts', () => {
    const onCloseHoldStateChange = vi.fn()
    render(<TaskInputQuickActions {...baseProps} onCloseHoldStateChange={onCloseHoldStateChange} />)

    const button = screen.getByRole('button', { name: '长按关闭任务' })
    fireEvent.pointerDown(button, { button: 0, pointerId: 3 })
    act(() => vi.advanceTimersByTime(700))
    fireEvent.pointerUp(button, { pointerId: 3 })
    act(() => vi.advanceTimersByTime(1000))

    expect(baseProps.onCloseTask).not.toHaveBeenCalled()
    expect(onCloseHoldStateChange).toHaveBeenLastCalledWith('idle')
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it('cancels an active hold when the pointer interaction is interrupted', () => {
    const onCloseHoldStateChange = vi.fn()
    render(<TaskInputQuickActions {...baseProps} onCloseHoldStateChange={onCloseHoldStateChange} />)

    const button = screen.getByRole('button', { name: '长按关闭任务' })
    fireEvent.pointerDown(button, { button: 0, pointerId: 4 })
    act(() => vi.advanceTimersByTime(500))
    fireEvent.pointerCancel(button, { pointerId: 4 })
    act(() => vi.advanceTimersByTime(1000))

    expect(baseProps.onCloseTask).not.toHaveBeenCalled()
    expect(onCloseHoldStateChange).toHaveBeenLastCalledWith('idle')
  })

  it('cancels an active hold when pointer capture is lost', () => {
    const onCloseHoldStateChange = vi.fn()
    render(<TaskInputQuickActions {...baseProps} onCloseHoldStateChange={onCloseHoldStateChange} />)

    const button = screen.getByRole('button', { name: '长按关闭任务' })
    fireEvent.pointerDown(button, { button: 0, pointerId: 5 })
    act(() => vi.advanceTimersByTime(500))
    fireEvent.lostPointerCapture(button, { pointerId: 5 })
    act(() => vi.advanceTimersByTime(1000))

    expect(baseProps.onCloseTask).not.toHaveBeenCalled()
    expect(onCloseHoldStateChange).toHaveBeenLastCalledWith('idle')
  })

  it('supports holding Space for keyboard users', async () => {
    const onCloseHoldStateChange = vi.fn()
    const pendingClose = new Promise<void>(() => undefined)
    const onCloseTask = vi.fn(() => pendingClose)
    render(
      <TaskInputQuickActions
        {...baseProps}
        onCloseTask={onCloseTask}
        onCloseHoldStateChange={onCloseHoldStateChange}
      />,
    )

    const button = screen.getByRole('button', { name: '长按关闭任务' })
    fireEvent.keyDown(button, { key: ' ' })
    await act(async () => {
      vi.advanceTimersByTime(1200)
      await Promise.resolve()
    })

    expect(onCloseTask).toHaveBeenCalledOnce()
    expect(onCloseHoldStateChange).toHaveBeenLastCalledWith('submitting')
  })

  it('keeps the replacement reopen button disabled until the closing press is released', () => {
    const onReopenTask = vi.fn()
    const pendingClose = new Promise<void>(() => undefined)
    const { rerender } = render(
      <TaskInputQuickActions
        {...baseProps}
        onCloseTask={() => pendingClose}
        onReopenTask={onReopenTask}
      />,
    )

    const closeButton = screen.getByRole('button', { name: '长按关闭任务' })
    fireEvent.pointerDown(closeButton, { button: 0, pointerId: 6 })
    act(() => vi.advanceTimersByTime(1200))

    rerender(
      <TaskInputQuickActions
        {...baseProps}
        isClosed
        onCloseTask={() => pendingClose}
        onReopenTask={onReopenTask}
      />,
    )
    const reopenButton = screen.getByRole('button', { name: '重新打开' })
    expect(reopenButton).toBeDisabled()

    fireEvent.pointerUp(reopenButton, { pointerId: 6 })
    fireEvent.click(reopenButton)
    expect(onReopenTask).not.toHaveBeenCalled()

    act(() => vi.runOnlyPendingTimers())
    expect(reopenButton).toBeEnabled()
    fireEvent.click(reopenButton)
    expect(onReopenTask).toHaveBeenCalledOnce()
  })
})
