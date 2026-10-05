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
vi.mock('@/components/tasks/workflow-sheet.js', () => ({ WorkflowSheet: () => null }))
vi.mock('@/components/tasks/task-agent-sheet.js', () => ({ TaskAgentSheet: () => null }))

function task(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    id: 5,
    repoId: 1,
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
    isPinned: false,
    pinnedAt: null,
    watching: false,
    recurrenceRule: null,
    dtstart: null,
    lastRunAt: null,
    lastTriggeredAt: null,
    recurringAgentIds: [],
    autoFollowUpEnabled: false,
    autoFollowUpLastActivityAt: null,
    ...overrides,
  }
}

function renderBar(overrides: Partial<TaskConfig> = {}, props: Record<string, unknown> = {}) {
  return render(
    <TaskInputBar
      taskId={5}
      onSend={vi.fn().mockResolvedValue(true)}
      onCloseTask={vi.fn()}
      onReopenTask={vi.fn()}
      sending={false}
      isClosed={false}
      task={task(overrides)}
      {...props}
    />,
  )
}

describe('TaskInputBar 自动跟进开关', () => {
  beforeEach(() => {
    useTaskDraftStore.setState({ drafts: {} })
  })

  it('运行中显示开关，点击即切换', () => {
    const onToggleAutoFollowUp = vi.fn()
    renderBar({ agentIds: [1] }, { onToggleAutoFollowUp })

    const chip = screen.getByRole('button', { name: '自动跟进' })
    expect(chip).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(chip)
    expect(onToggleAutoFollowUp).toHaveBeenCalledWith(true)
  })

  it('已开启时高亮', () => {
    renderBar({ agentIds: [1] }, { autoFollowUpEnabled: true })
    expect(screen.getByRole('button', { name: '自动跟进' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('待办（无 Agent）不显示开关', () => {
    renderBar({ agentIds: [] })
    expect(screen.queryByRole('button', { name: '自动跟进' })).toBeNull()
  })

  it('已关闭不显示开关', () => {
    renderBar({ agentIds: [1] }, { isClosed: true })
    expect(screen.queryByRole('button', { name: '自动跟进' })).toBeNull()
  })
})
