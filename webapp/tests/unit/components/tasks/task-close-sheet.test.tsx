import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskInputQuickActions } from '@/components/tasks/task-input-quick-actions.js'

vi.mock('@/utils/platform', () => ({ isCapacitor: () => true }))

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
  currentStage: 'discussing' as const,
  onOpenAgents: vi.fn(),
  onOpenWorkflow: vi.fn(),
  onCloseTask: vi.fn(),
  onReopenTask: vi.fn(),
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

describe('Task close sheet interaction', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(window.history, 'pushState').mockImplementation(() => undefined)
    vi.spyOn(window.history, 'back').mockImplementation(() => undefined)
  })

  it('opens a single-action sheet without closing the task', () => {
    render(<TaskInputQuickActions {...baseProps} />)

    fireEvent.click(screen.getByRole('button', { name: '关闭任务' }))

    const sheet = screen.getByRole('dialog')
    expect(within(sheet).getByRole('heading', { name: '关闭任务' })).toBeInTheDocument()
    expect(
      within(sheet).getByText('关闭后将停止智能体、清除凭证文件，约 10 分钟后删除任务工作目录。'),
    ).toBeInTheDocument()
    expect(within(sheet).getAllByRole('button')).toHaveLength(1)
    expect(within(sheet).queryByRole('button', { name: '取消' })).not.toBeInTheDocument()
    expect(baseProps.onCloseTask).not.toHaveBeenCalled()
  })

  it('adds the recurring-task consequence without adding a second action', () => {
    render(<TaskInputQuickActions {...baseProps} isRecurring />)

    fireEvent.click(screen.getByRole('button', { name: '关闭任务' }))

    const sheet = screen.getByRole('dialog')
    expect(
      within(sheet).getByText(
        '关闭后将停止智能体、清除凭证文件，约 10 分钟后删除任务工作目录，同时生成下一个重复任务。',
      ),
    ).toBeInTheDocument()
    expect(within(sheet).getAllByRole('button')).toHaveLength(1)
  })

  it('uses a light danger button and submits exactly once while pending', async () => {
    const close = deferred<void>()
    const onCloseTask = vi.fn(() => close.promise)
    render(<TaskInputQuickActions {...baseProps} onCloseTask={onCloseTask} />)
    fireEvent.click(screen.getByRole('button', { name: '关闭任务' }))

    const sheet = screen.getByRole('dialog')
    const confirm = within(sheet).getByRole('button', { name: '关闭任务' })
    expect(confirm).toHaveClass(
      'bg-destructive/10',
      'text-destructive',
      'hover:bg-destructive/15',
      'hover:text-destructive',
    )
    expect(confirm).not.toHaveClass('border')

    fireEvent.click(confirm)
    fireEvent.click(confirm)

    expect(onCloseTask).toHaveBeenCalledOnce()
    expect(within(sheet).getByRole('button', { name: '正在关闭…' })).toBeDisabled()

    close.resolve()
    await waitFor(() => expect(sheet).toHaveAttribute('data-state', 'closed'))
  })

  it('keeps the sheet open with a visible error and allows retry', async () => {
    const onCloseTask = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('临时凭证清理失败'))
      .mockResolvedValueOnce(undefined)
    render(<TaskInputQuickActions {...baseProps} onCloseTask={onCloseTask} />)
    fireEvent.click(screen.getByRole('button', { name: '关闭任务' }))

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭任务' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('临时凭证清理失败')
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭任务' }))
    expect(onCloseTask).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed'))
  })

  it('uses Android history to close the sheet without navigating back twice', async () => {
    render(<TaskInputQuickActions {...baseProps} />)
    const trigger = screen.getByRole('button', { name: '关闭任务' })
    fireEvent.click(trigger)

    expect(window.history.pushState).toHaveBeenCalledOnce()
    act(() => window.dispatchEvent(new PopStateEvent('popstate')))

    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed'))
    expect(window.history.back).not.toHaveBeenCalled()
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('dismisses with Escape or the overlay without closing the task', async () => {
    const { container } = render(<TaskInputQuickActions {...baseProps} />)
    const trigger = screen.getByRole('button', { name: '关闭任务' })

    fireEvent.click(trigger)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed'))

    fireEvent.click(trigger)
    const overlay = container.ownerDocument.querySelector('[data-vaul-overlay]')
    expect(overlay).not.toBeNull()
    fireEvent.pointerDown(overlay as Element)
    fireEvent.click(overlay as Element)

    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed'))
    expect(baseProps.onCloseTask).not.toHaveBeenCalled()
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('keeps the Android history guard while close submission is pending', async () => {
    const close = deferred<void>()
    render(<TaskInputQuickActions {...baseProps} onCloseTask={() => close.promise} />)
    fireEvent.click(screen.getByRole('button', { name: '关闭任务' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭任务' }))

    act(() => window.dispatchEvent(new PopStateEvent('popstate')))

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(window.history.pushState).toHaveBeenCalledTimes(2)
    expect(window.history.back).not.toHaveBeenCalled()

    close.resolve()
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed'))
  })

  it('shows a restore icon on the reopen action', () => {
    render(<TaskInputQuickActions {...baseProps} isClosed />)

    const button = screen.getByRole('button', { name: '重新打开' })
    expect(button.querySelector('svg')).toBeInTheDocument()
  })
})
