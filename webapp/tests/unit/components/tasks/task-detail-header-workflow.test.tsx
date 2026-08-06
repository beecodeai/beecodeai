import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { TaskDetailHeader } from '@/components/tasks/task-detail-header.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'

const TASK: TaskConfig = {
  id: 'repo_1',
  num: 1,
  repoId: 'repo',
  title: '六阶段流程',
  description: '',
  status: 'open',
  agentIds: [],
  pausedAgentIds: [],
  executorAgentId: null,
  reviewerAgentId: null,
  workflowStage: 'acceptance',
  privilegedMode: true,
  lastEventId: 1,
  parentId: null,
  relatedIds: [],
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
  isRecurring: false,
  recurrenceRule: null,
  dtstart: null,
  nextRunAt: null,
  lastTriggeredAt: null,
  recurringAgentIds: [],
}

describe('TaskDetailHeader workflow badge', () => {
  it('在任务编号右侧显示 Workflow 阶段和小型特权标识，不显示 legacy Stage', () => {
    render(
      <MemoryRouter>
        <TaskDetailHeader task={TASK} />
      </MemoryRouter>,
    )

    expect(screen.getByText('repo#1')).toBeInTheDocument()
    expect(screen.getByText('验收')).toBeInTheDocument()
    expect(screen.getByText('特权')).toBeInTheDocument()
  })
})
