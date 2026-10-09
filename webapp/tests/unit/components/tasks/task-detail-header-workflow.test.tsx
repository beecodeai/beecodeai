import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { describe, expect, it } from 'vitest'
import { TaskDetailHeader } from '@/components/tasks/task-detail-header.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'

const TASK: TaskConfig = {
  id: 101,
  repoId: 1,
  title: '五阶段流程',
  description: '',
  status: 'open',
  agentIds: [],
  pausedAgentIds: [],
  executorAgentId: null,
  reviewerAgentId: null,
  workflowStage: 'acceptance',
  privilegedMode: true,
  autoFollowUpEnabled: true,
  lastEventId: 1,
  parentTaskId: null,
  parentTitle: null,
  relatedIds: [],
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
  isRecurring: false,
  isPinned: false,
  pinnedAt: null,
  recurrenceRule: null,
  dtstart: null,
  nextRunAt: null,
  lastTriggeredAt: null,
  recurringAgentIds: [],
}

describe('TaskDetailHeader workflow badge', () => {
  it('在任务编号右侧显示阶段、特权、自动跟进标记，且不再有置顶按钮', () => {
    render(
      <MemoryRouter>
        <TaskDetailHeader task={TASK} repoName="BeeCodeAI" />
      </MemoryRouter>,
    )

    expect(screen.getByText('BeeCodeAI#101')).toBeInTheDocument()
    expect(screen.getByText('验收')).toBeInTheDocument()
    expect(screen.getByLabelText('特权模式已开启')).toBeVisible()
    expect(screen.getByLabelText('自动跟进已开启')).toBeVisible()
    expect(screen.queryByRole('button', { name: '置顶任务' })).not.toBeInTheDocument()
  })

  it('在特权和自动跟进关闭时不显示对应标记', () => {
    render(
      <MemoryRouter>
        <TaskDetailHeader
          task={{ ...TASK, privilegedMode: false, autoFollowUpEnabled: false }}
        />
      </MemoryRouter>,
    )

    expect(screen.queryByLabelText('特权模式已开启')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('自动跟进已开启')).not.toBeInTheDocument()
  })
})

it('returns Task detail to the Task list even when history contains another detail entry', async () => {
  render(
    <MemoryRouter initialEntries={['/home/tasks/old', '/home/tasks/task-1']} initialIndex={1}>
      <Routes>
        <Route path="/home" element={<div>Task list reached</div>} />
        <Route path="/home/tasks/:id" element={<TaskDetailHeader task={TASK} />} />
      </Routes>
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '返回任务列表' }))
  expect(await screen.findByText('Task list reached')).toBeInTheDocument()
})
