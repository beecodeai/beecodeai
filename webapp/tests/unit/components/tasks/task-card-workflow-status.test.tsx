import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TaskCardWorkflowStatus } from '@/components/tasks/task-card-workflow-status'
import { WORKFLOW_STAGE_LABELS, WORKFLOW_STAGES } from '@/lib/task-workflow'

describe('TaskCardWorkflowStatus', () => {
  it.each(WORKFLOW_STAGES)('shows the %s stage icon and Chinese label', (workflowStage) => {
    render(
      <TaskCardWorkflowStatus
        task={{ workflowStage, privilegedMode: false, autoFollowUpEnabled: false }}
      />,
    )

    expect(screen.getByText(WORKFLOW_STAGE_LABELS[workflowStage])).toBeVisible()
  })

  it('only shows privilege and auto follow-up icons when enabled', () => {
    const { rerender } = render(
      <TaskCardWorkflowStatus
        task={{ workflowStage: 'discussing', privilegedMode: false, autoFollowUpEnabled: false }}
      />,
    )

    expect(screen.queryByLabelText('特权模式已开启')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('自动跟进已开启')).not.toBeInTheDocument()

    rerender(
      <TaskCardWorkflowStatus
        task={{ workflowStage: 'discussing', privilegedMode: true, autoFollowUpEnabled: true }}
      />,
    )

    expect(screen.getByLabelText('特权模式已开启')).toBeVisible()
    expect(screen.getByLabelText('自动跟进已开启')).toBeVisible()
  })

  it('keeps the workflow stage after the optional status icons', () => {
    render(
      <TaskCardWorkflowStatus
        task={{ workflowStage: 'developing', privilegedMode: true, autoFollowUpEnabled: true }}
      />,
    )

    const stage = screen.getByText('实施')
    const privilege = screen.getByLabelText('特权模式已开启')
    const autoFollowUp = screen.getByLabelText('自动跟进已开启')

    expect(privilege.compareDocumentPosition(stage) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    expect(autoFollowUp.compareDocumentPosition(stage) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
  })
})
