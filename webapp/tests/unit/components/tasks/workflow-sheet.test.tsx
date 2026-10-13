import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { WorkflowSheet } from '@/components/tasks/workflow-sheet.js'

describe('WorkflowSheet', () => {
  it('展示五阶段，且讨论阶段显示 Boss 实施授权操作', () => {
    render(
      <WorkflowSheet
        open
        currentStage="discussing"
        privilegedMode={false}
        canEnterPrivileged
        selectedAction={null}
        onClose={vi.fn()}
        onSelect={vi.fn()}
      />,
    )

    for (const label of ['讨论', '实施', '审查', '验收', '完成']) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    expect(screen.queryByText('提案')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '回到讨论' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '批准实施' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '结束流程' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '开启特权' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '验收完成' })).not.toBeInTheDocument()
    expect(screen.queryByText('等待你审批方案')).not.toBeInTheDocument()
  })

  it('非负责人不显示开启特权（仅负责人可开启）', () => {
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

    expect(screen.queryByRole('button', { name: '开启特权' })).not.toBeInTheDocument()
  })

  it('讨论阶段可选择结束流程', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    render(
      <WorkflowSheet
        open
        currentStage="discussing"
        privilegedMode={false}
        canEnterPrivileged={false}
        selectedAction={null}
        onClose={onClose}
        onSelect={onSelect}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '结束流程' }))

    expect(onSelect).toHaveBeenCalledWith('end')
    expect(onClose).toHaveBeenCalled()
  })

  it('为流程对话框提供无障碍说明', () => {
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

    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      '查看五阶段进度并选择当前可执行的流程操作',
    )
  })

  it('选择操作后回传 workflow action 并关闭 Sheet', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    render(
      <WorkflowSheet
        open
        currentStage="acceptance"
        privilegedMode={false}
        canEnterPrivileged={false}
        selectedAction={null}
        onClose={onClose}
        onSelect={onSelect}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '验收完成' }))

    expect(onSelect).toHaveBeenCalledWith('accept')
    expect(onClose).toHaveBeenCalled()
  })

  it('已选操作只能在 Sheet 内清除', () => {
    const onSelect = vi.fn()
    render(
      <WorkflowSheet
        open
        currentStage="acceptance"
        privilegedMode={false}
        canEnterPrivileged={false}
        selectedAction="reject"
        onClose={vi.fn()}
        onSelect={onSelect}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '清除已选操作' }))
    expect(onSelect).toHaveBeenCalledWith(null)
  })

  it('传入自动跟进时展示说明与状态按钮，点击即时回调且不关闭 sheet', () => {
    const onToggleAutoFollowUp = vi.fn()
    const onClose = vi.fn()
    render(
      <WorkflowSheet
        open
        currentStage="discussing"
        privilegedMode={false}
        canEnterPrivileged={false}
        selectedAction={null}
        onClose={onClose}
        onSelect={vi.fn()}
        autoFollowUp={{ enabled: false }}
        onToggleAutoFollowUp={onToggleAutoFollowUp}
      />,
    )

    expect(screen.getByText('15 分钟无智能体回复时自动跟进')).toBeInTheDocument()
    const button = screen.getByRole('button', { name: '自动跟进' })
    expect(button).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(button)
    expect(onToggleAutoFollowUp).toHaveBeenCalledWith(true)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('自动跟进已开启时按钮高亮', () => {
    render(
      <WorkflowSheet
        open
        currentStage="discussing"
        privilegedMode={false}
        canEnterPrivileged={false}
        selectedAction={null}
        onClose={vi.fn()}
        onSelect={vi.fn()}
        autoFollowUp={{ enabled: true }}
        onToggleAutoFollowUp={vi.fn()}
      />,
    )

    const button = screen.getByRole('button', { name: '自动跟进' })
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(button).toHaveTextContent('已开启')
  })

  it('自动跟进请求中禁用', () => {
    render(
      <WorkflowSheet
        open
        currentStage="discussing"
        privilegedMode={false}
        canEnterPrivileged={false}
        selectedAction={null}
        onClose={vi.fn()}
        onSelect={vi.fn()}
        autoFollowUp={{ enabled: false, pending: true }}
        onToggleAutoFollowUp={vi.fn()}
      />,
    )

    expect(screen.getByRole('button', { name: '自动跟进' })).toBeDisabled()
  })

  it('不传自动跟进时整块不渲染', () => {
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

    expect(screen.queryByRole('button', { name: '自动跟进' })).toBeNull()
    expect(screen.queryByText('15 分钟无智能体回复时自动跟进')).toBeNull()
  })

  it('已开启时只提供关闭特权，且复用相同 action 选择交互', () => {
    const onSelect = vi.fn()
    render(
      <WorkflowSheet
        open
        currentStage="developing"
        privilegedMode
        canEnterPrivileged={false}
        selectedAction={null}
        onClose={vi.fn()}
        onSelect={onSelect}
      />,
    )

    expect(screen.queryByRole('button', { name: '开启特权' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭特权' }))
    expect(onSelect).toHaveBeenCalledWith('exit-privileged')
  })
})
