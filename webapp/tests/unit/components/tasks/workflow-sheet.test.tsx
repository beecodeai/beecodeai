import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { WorkflowSheet } from '@/components/tasks/workflow-sheet.js'

describe('WorkflowSheet', () => {
  it('展示六阶段，且只显示当前 Boss 合法操作', () => {
    render(
      <WorkflowSheet
        open
        currentStage="proposed"
        selectedAction={null}
        onClose={vi.fn()}
        onSelect={vi.fn()}
      />,
    )

    for (const label of ['讨论', '提案', '实施', '审查', '验收', '完成']) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: '退回讨论' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '批准实施' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '验收完成' })).not.toBeInTheDocument()
    expect(screen.queryByText('等待你审批方案')).not.toBeInTheDocument()
  })

  it('为流程对话框提供无障碍说明', () => {
    render(
      <WorkflowSheet
        open
        currentStage="discussing"
        selectedAction={null}
        onClose={vi.fn()}
        onSelect={vi.fn()}
      />,
    )

    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      '查看六阶段进度并选择当前可执行的流程操作',
    )
  })

  it('选择操作后回传 workflow action 并关闭 Sheet', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    render(
      <WorkflowSheet
        open
        currentStage="acceptance"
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
        selectedAction="reject"
        onClose={vi.fn()}
        onSelect={onSelect}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '清除已选操作' }))
    expect(onSelect).toHaveBeenCalledWith(null)
  })
})
