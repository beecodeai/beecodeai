import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TaskDetailHeader } from '@/components/tasks/task-detail-header.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { useStageStore } from '@/services/stage-store.js'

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
  stage: 'prmerge',
  workflowStage: 'acceptance',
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
  beforeEach(() => {
    useStageStore.setState({
      stages: [
        {
          id: 'prmerge',
          autoComment: null,
          mentionedAgentIds: [],
          bossOnly: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
  })

  afterEach(() => useStageStore.setState({ stages: [] }))

  it('在任务编号右侧同时显示 legacy Stage 和 Workflow 阶段', () => {
    render(
      <MemoryRouter>
        <TaskDetailHeader task={TASK} />
      </MemoryRouter>,
    )

    expect(screen.getByText('repo#1')).toBeInTheDocument()
    expect(screen.getByText('prmerge')).toBeInTheDocument()
    expect(screen.getByText('验收')).toBeInTheDocument()
  })

  it('legacy Stage 配置已删除时显示 orphaned 样式', () => {
    useStageStore.setState({ stages: [] })

    render(
      <MemoryRouter>
        <TaskDetailHeader task={TASK} />
      </MemoryRouter>,
    )

    const orphaned = screen.getByText('prmerge(已删除)')
    expect(orphaned).toHaveClass('line-through')
  })
})
