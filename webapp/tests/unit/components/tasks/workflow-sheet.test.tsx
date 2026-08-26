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
    expect(screen.getByRole('button', { name: '结束任务' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '开启特权' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '验收完成' })).not.toBeInTheDocument()
    expect(screen.queryByText('等待你审批方案')).not.toBeInTheDocument()
  })

  it('讨论阶段可选择结束任务', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    render(
      <WorkflowSheet
        open
        currentStage="discussing"
        privilegedMode={false}
        selectedAction={null}
        onClose={onClose}
        onSelect={onSelect}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '结束任务' }))

    expect(onSelect).toHaveBeenCalledWith('end')
    expect(onClose).toHaveBeenCalled()
  })

  it('为流程对话框提供无障碍说明', () => {
    render(
      <WorkflowSheet
        open
        currentStage="discussing"
        privilegedMode={false}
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
        selectedAction="reject"
        onClose={vi.fn()}
        onSelect={onSelect}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '清除已选操作' }))
    expect(onSelect).toHaveBeenCalledWith(null)
  })

  it('已开启时只提供关闭特权，且复用相同 action 选择交互', () => {
    const onSelect = vi.fn()
    render(
      <WorkflowSheet
        open
        currentStage="developing"
        privilegedMode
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
