import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskInputQuickActions } from '@/components/tasks/task-input-quick-actions.js'
import { consumeOverlayBack } from '@/navigation/overlay-back'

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

  it('opens a confirm sheet with a visible cancel, without closing the task', () => {
    render(<TaskInputQuickActions {...baseProps} />)

    fireEvent.click(screen.getByRole('button', { name: '关闭任务' }))

    const sheet = screen.getByRole('dialog')
    expect(within(sheet).getByRole('heading', { name: '关闭任务' })).toBeInTheDocument()
    expect(
      within(sheet).getByText('关闭后将停止智能体、清除凭证文件，约 10 分钟后删除任务工作目录。'),
    ).toBeInTheDocument()
    // 确认层必须有可见的「否」：危险操作 + 取消，两个按钮全宽竖排。
    expect(within(sheet).getAllByRole('button')).toHaveLength(2)
    expect(within(sheet).getByRole('button', { name: '取消' })).toBeInTheDocument()
    expect(baseProps.onCloseTask).not.toHaveBeenCalled()
  })

  it('adds the recurring-task consequence without adding another action', () => {
    render(<TaskInputQuickActions {...baseProps} isRecurring />)

    fireEvent.click(screen.getByRole('button', { name: '关闭任务' }))

    const sheet = screen.getByRole('dialog')
    expect(
      within(sheet).getByText(
        '关闭后将停止智能体、清除凭证文件，约 10 分钟后删除任务工作目录，同时生成下一个重复任务。',
      ),
    ).toBeInTheDocument()
    expect(within(sheet).getAllByRole('button')).toHaveLength(2)
  })

  it('uses a light danger button and submits exactly once while pending', async () => {
    const close = deferred<void>()
    const onCloseTask = vi.fn(() => close.promise)
    render(<TaskInputQuickActions {...baseProps} onCloseTask={onCloseTask} />)
    fireEvent.click(screen.getByRole('button', { name: '关闭任务' }))

    const sheet = screen.getByRole('dialog')
    const confirm = within(sheet).getByRole('button', { name: '关闭任务' })
    // 复用会话确认「关闭对话」的浅红设计，值只在 Button 变体里定义一次
    expect(confirm).toHaveClass('bg-red-50', 'text-red-600', 'hover:bg-red-100')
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

  it('closes via the Android back handler without navigating back twice', async () => {
    render(<TaskInputQuickActions {...baseProps} />)
    const trigger = screen.getByRole('button', { name: '关闭任务' })
    fireEvent.click(trigger)

    // 覆盖层返回键由 drawer.tsx 统一注册，不再走 history.pushState。
    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })

    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed'))
    expect(window.history.back).not.toHaveBeenCalled()
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('dismisses with Escape or the overlay without closing the task', async () => {
    const { container } = render(<TaskInputQuickActions {...baseProps} />)
    const trigger = screen.getByRole('button', { name: '关闭任务' })

    // 真实点击会先聚焦触发器；Modal 关闭后要回到这个元素。
    act(() => trigger.focus())
    fireEvent.click(trigger)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed'))

    act(() => trigger.focus())
    fireEvent.click(trigger)
    const overlay = container.ownerDocument.querySelector('[data-vaul-overlay]')
    expect(overlay).not.toBeNull()
    fireEvent.pointerDown(overlay as Element)
    fireEvent.click(overlay as Element)

    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed'))
    expect(baseProps.onCloseTask).not.toHaveBeenCalled()
    // 回焦走 rAF，并行负载下会晚一两帧：先等一帧再断言，别靠放宽超时
    await act(async () => {
      await new Promise(requestAnimationFrame)
    })
    await waitFor(() => expect(trigger).toHaveFocus(), { timeout: 3000 })
  })

  it('keeps the back guard while close submission is pending', async () => {
    const close = deferred<void>()
    render(<TaskInputQuickActions {...baseProps} onCloseTask={() => close.promise} />)
    fireEvent.click(screen.getByRole('button', { name: '关闭任务' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭任务' }))

    // 提交中：返回键被消费但弹层不关。
    act(() => {
      consumeOverlayBack()
    })

    expect(screen.getByRole('dialog')).toBeInTheDocument()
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
