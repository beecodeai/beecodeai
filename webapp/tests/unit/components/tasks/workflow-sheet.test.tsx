import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { WorkflowSheet } from '@/components/tasks/workflow-sheet.js'

type SheetProps = React.ComponentProps<typeof WorkflowSheet>

function renderSheet(overrides: Partial<SheetProps> = {}) {
  return render(
    <WorkflowSheet
      open
      currentStage="discussing"
      privilegedMode={false}
      canUseOwnerActions
      selectedAction={null}
      onClose={vi.fn()}
      onSelect={vi.fn()}
      {...overrides}
    />,
  )
}

describe('WorkflowSheet', () => {
  it('负责人：展示四阶段与当前阶段动作，按钮可点', () => {
    renderSheet()

    for (const label of ['讨论', '实施', '验收', '完成']) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    expect(screen.queryByText('审查')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '批准实施' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '结束流程' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '开启特权' })).toBeEnabled()
    // 讨论阶段没有退回实施。
    expect(screen.queryByRole('button', { name: '退回实施' })).not.toBeInTheDocument()
  })

  it('非负责人：动作按钮仍然显示，但置灰不可点，并给一句统一说明', () => {
    renderSheet({ canUseOwnerActions: false })

    for (const name of ['批准实施', '结束流程', '开启特权']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    expect(screen.getByText('只有任务负责人可以执行流程操作')).toBeInTheDocument()
  })

  it('非负责人点击置灰按钮不触发选择、不关闭面板', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    renderSheet({ canUseOwnerActions: false, onSelect, onClose })

    fireEvent.click(screen.getByRole('button', { name: '结束流程' }))

    expect(onSelect).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('负责人没有说明文案', () => {
    renderSheet()
    expect(screen.queryByText('只有任务负责人可以执行流程操作')).not.toBeInTheDocument()
  })

  it('讨论阶段可选择结束流程', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    renderSheet({ onSelect, onClose })

    fireEvent.click(screen.getByRole('button', { name: '结束流程' }))

    expect(onSelect).toHaveBeenCalledWith('end')
    expect(onClose).toHaveBeenCalled()
  })

  it('为流程对话框提供无障碍说明', () => {
    renderSheet()
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      '查看四阶段进度并选择当前可执行的流程操作',
    )
  })

  it('验收阶段选择操作后回传 workflow action 并关闭 Sheet', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    renderSheet({ currentStage: 'acceptance', onSelect, onClose })

    fireEvent.click(screen.getByRole('button', { name: '验收通过' }))

    expect(onSelect).toHaveBeenCalledWith('confirm')
    expect(onClose).toHaveBeenCalled()
  })

  it('已选操作只能在 Sheet 内清除', () => {
    const onSelect = vi.fn()
    renderSheet({ currentStage: 'acceptance', selectedAction: 'reject', onSelect })

    fireEvent.click(screen.getByRole('button', { name: '清除已选操作' }))
    expect(onSelect).toHaveBeenCalledWith(null)
  })

  it('负责人：自动跟进可开关，点击即时回调且不关闭 sheet', () => {
    const onToggleAutoFollowUp = vi.fn()
    const onClose = vi.fn()
    renderSheet({
      onClose,
      autoFollowUp: { enabled: false, canEnable: true },
      onToggleAutoFollowUp,
    })

    expect(screen.getByText('15 分钟无智能体回复时自动跟进')).toBeInTheDocument()
    const button = screen.getByRole('button', { name: '自动跟进' })
    expect(button).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(button)
    expect(onToggleAutoFollowUp).toHaveBeenCalledWith(true)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('负责人：自动跟进已开启时按钮高亮', () => {
    renderSheet({
      autoFollowUp: { enabled: true, canEnable: true },
      onToggleAutoFollowUp: vi.fn(),
    })

    const button = screen.getByRole('button', { name: '自动跟进' })
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(button).toHaveTextContent('已开启')
  })

  it('自动跟进请求中禁用', () => {
    renderSheet({
      autoFollowUp: { enabled: false, pending: true, canEnable: true },
      onToggleAutoFollowUp: vi.fn(),
    })

    expect(screen.getByRole('button', { name: '自动跟进' })).toBeDisabled()
  })

  it('不传自动跟进时整块不渲染', () => {
    renderSheet()

    expect(screen.queryByRole('button', { name: '自动跟进' })).toBeNull()
    expect(screen.queryByText('15 分钟无智能体回复时自动跟进')).toBeNull()
  })

  it('非负责人：自动跟进未开启时整块不渲染（不许开）', () => {
    renderSheet({
      canUseOwnerActions: false,
      autoFollowUp: { enabled: false, canEnable: false },
      onToggleAutoFollowUp: vi.fn(),
    })

    expect(screen.queryByRole('button', { name: '自动跟进' })).toBeNull()
  })

  it('非负责人：自动跟进已开启时只能关闭', () => {
    const onToggleAutoFollowUp = vi.fn()
    renderSheet({
      canUseOwnerActions: false,
      autoFollowUp: { enabled: true, canEnable: false },
      onToggleAutoFollowUp,
    })

    const button = screen.getByRole('button', { name: '自动跟进' })
    expect(button).toHaveTextContent('关闭')
    expect(button).toBeEnabled()
    fireEvent.click(button)
    expect(onToggleAutoFollowUp).toHaveBeenCalledWith(false)
  })

  it('特权已开启时只提供关闭特权（负责人）', () => {
    const onSelect = vi.fn()
    renderSheet({ currentStage: 'developing', privilegedMode: true, onSelect })

    expect(screen.queryByRole('button', { name: '开启特权' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭特权' }))
    expect(onSelect).toHaveBeenCalledWith('exit-privileged')
  })
})
