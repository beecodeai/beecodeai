import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskInputBar } from '@/components/tasks/task-input-bar.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { useTaskDraftStore } from '@/services/task-draft-store.js'

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    credential: { list: () => new Promise(() => {}) },
    repo: { list: () => new Promise(() => {}) },
  }),
}))
vi.mock('@/components/tasks/task-agent-sheet.js', () => ({ TaskAgentSheet: () => null }))

const ME = 7
const OTHER = 9

function task(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    id: 5,
    repoId: 1,
    teamId: 1,
    title: '任务',
    description: '',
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
    watching: false,
    recurrenceRule: null,
    dtstart: null,
    lastRunAt: null,
    lastTriggeredAt: null,
    recurringAgentIds: [],
    autoFollowUpEnabled: false,
    autoFollowUpLastActivityAt: null,
    ownerUserId: ME,
    createdByUserId: ME,
    ...overrides,
  }
}

function renderBar(overrides: Partial<TaskConfig> = {}) {
  return render(
    <TaskInputBar
      taskId={5}
      onSend={vi.fn().mockResolvedValue(true)}
      onCloseTask={vi.fn()}
      onReopenTask={vi.fn()}
      sending={false}
      isClosed={false}
      currentUserId={ME}
      task={task(overrides)}
    />,
  )
}

function openWorkflowSheet() {
  fireEvent.click(screen.getByRole('button', { name: '流程' }))
}

describe('TaskInputBar 流程动作可见性', () => {
  beforeEach(() => {
    useTaskDraftStore.setState({ drafts: {} })
  })

  it('负责人：流程动作可点，没有额外说明', () => {
    renderBar({ ownerUserId: ME })
    openWorkflowSheet()

    expect(screen.getByRole('button', { name: '批准实施' })).toBeEnabled()
    expect(screen.queryByText('只有任务负责人可以执行流程操作')).not.toBeInTheDocument()
  })

  it('创建人且任务还没有负责人：动作可点，也不显示说明', () => {
    renderBar({ ownerUserId: null, createdByUserId: ME })
    openWorkflowSheet()

    expect(screen.getByRole('button', { name: '批准实施' })).toBeEnabled()
    expect(screen.queryByText('只有任务负责人可以执行流程操作')).not.toBeInTheDocument()
  })

  it('非负责人：动作置灰，只有一句说明，点了也不会选中', () => {
    renderBar({ ownerUserId: OTHER, createdByUserId: OTHER })
    openWorkflowSheet()

    const approve = screen.getByRole('button', { name: '批准实施' })
    expect(approve).toBeDisabled()
    expect(screen.getByText('只有任务负责人可以执行流程操作')).toBeInTheDocument()

    fireEvent.click(approve)
    // 置灰按钮不响应：面板不关闭、也没有产生「已选操作」。
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '清除已选操作' })).not.toBeInTheDocument()
  })

  it('非创建人且任务还没有负责人：动作置灰且只有一句说明', () => {
    renderBar({ ownerUserId: null, createdByUserId: OTHER })
    openWorkflowSheet()

    expect(screen.getByRole('button', { name: '结束流程' })).toBeDisabled()
    expect(screen.getByText('只有任务负责人可以执行流程操作')).toBeInTheDocument()
  })
})
