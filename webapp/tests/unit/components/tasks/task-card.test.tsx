import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TaskCard } from '@/components/tasks/task-card'
import type { TaskConfig } from '@/lib/schemas/task-events.js'

vi.mock('@/services/repo-store', () => ({
  useRepoStore: (selector: (state: unknown) => unknown) =>
    selector({ getRepo: () => ({ id: 1, name: '库一' }) }),
}))
vi.mock('@/services/user-store', () => ({
  useUserStore: (selector: (state: unknown) => unknown) =>
    selector({ getUser: () => ({ id: 7, displayName: '张三' }) }),
}))
vi.mock('@/components/tasks/use-task-agent-presentations', () => ({
  useTaskAgentPresentations: () => ({ agents: [] }),
}))
vi.mock('@/components/tasks/task-card-workflow-status', () => ({
  TaskCardWorkflowStatus: () => null,
}))

function task(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    id: 5,
    repoId: 1,
    title: '任务标题',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 1,
    parentTaskId: null,
    parentTitle: null,
    relatedIds: [],
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    isRecurring: false,
    pinnedAt: null,
    ownerUserId: 7,
    watching: false,
    recurrenceRule: null,
    dtstart: null,
    nextRunAt: null,
    lastTriggeredAt: null,
    recurringAgentIds: [],
    ...overrides,
  }
}

describe('TaskCard 负责人失权', () => {
  it('失权：换成可区分的状态图标 + 琥珀色，名称保留、不写文字', () => {
    const { container } = render(
      <TaskCard
        timeBasis="read"
        task={task({ ownerAccessDenied: true })}
        isUnread={false}
        onClick={() => {}}
      />,
    )

    expect(container.querySelector('svg[aria-label="负责人已失权"]')).not.toBeNull()
    expect(container.querySelector('svg[aria-label="负责人"]')).toBeNull()
    expect(screen.getByText('张三')).toBeInTheDocument()
    expect(screen.queryByText(/已失权/)).not.toBeInTheDocument()
    expect(container.querySelector('.text-amber-700')).not.toBeNull()
  })

  it('正常：用负责人图标，不显示失权状态', () => {
    const { container } = render(
      <TaskCard
        timeBasis="read"
        task={task({ ownerAccessDenied: false })}
        isUnread={false}
        onClick={() => {}}
      />,
    )

    expect(container.querySelector('svg[aria-label="负责人"]')).not.toBeNull()
    expect(container.querySelector('svg[aria-label="负责人已失权"]')).toBeNull()
    expect(container.querySelector('.text-amber-700')).toBeNull()
  })
})

describe('TaskCard 负责人/创建人显示', () => {
  it('没有负责人时显示创建人，用创建人图标区分', () => {
    const { container } = render(
      <TaskCard
        timeBasis="read"
        task={task({ ownerUserId: null, createdByUserId: 7 })}
        isUnread={false}
        onClick={() => {}}
      />,
    )

    expect(container.querySelector('svg[aria-label="创建人"]')).not.toBeNull()
    expect(container.querySelector('svg[aria-label="负责人"]')).toBeNull()
    expect(screen.getByText('张三')).toBeInTheDocument()
    expect(screen.queryByText('未指派')).not.toBeInTheDocument()
  })

  it('负责人和创建人都没有时显示「未指派」', () => {
    const { container } = render(
      <TaskCard
        timeBasis="read"
        task={task({ ownerUserId: null, createdByUserId: null })}
        isUnread={false}
        onClick={() => {}}
      />,
    )

    expect(container.querySelector('svg[aria-label="未指派"]')).not.toBeNull()
    expect(screen.getByText('未指派')).toBeInTheDocument()
    expect(container.querySelector('svg[aria-label="创建人"]')).toBeNull()
  })
})
