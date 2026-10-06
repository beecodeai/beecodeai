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

/** 自动跟进已移入流程 sheet：先打开 sheet 再断言。 */
function openWorkflowSheet() {
  fireEvent.click(screen.getByRole('button', { name: '流程' }))
}

describe('TaskInputBar 自动跟进（流程 sheet 内）', () => {
  beforeEach(() => {
    useTaskDraftStore.setState({ drafts: {} })
  })

  it('运行中：打开流程 sheet 显示自动跟进，点击即切换', () => {
    const onToggleAutoFollowUp = vi.fn()
    renderBar({ agentIds: [1] }, { onToggleAutoFollowUp })

    openWorkflowSheet()

    const button = screen.getByRole('button', { name: '自动跟进' })
    expect(button).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(button)
    expect(onToggleAutoFollowUp).toHaveBeenCalledWith(true)
  })

  it('已开启时按钮高亮', () => {
    renderBar({ agentIds: [1] }, { autoFollowUpEnabled: true })

    openWorkflowSheet()

    expect(screen.getByRole('button', { name: '自动跟进' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('待办（无 Agent）不显示自动跟进', () => {
    renderBar({ agentIds: [] })

    openWorkflowSheet()

    expect(screen.queryByRole('button', { name: '自动跟进' })).toBeNull()
  })

  it('已关闭不显示自动跟进', () => {
    renderBar({ agentIds: [1] }, { isClosed: true })

    openWorkflowSheet()

    expect(screen.queryByRole('button', { name: '自动跟进' })).toBeNull()
  })

  it('流程已完成（任务未关闭）不显示自动跟进', () => {
    renderBar({ agentIds: [1], workflowStage: 'done' })

    openWorkflowSheet()

    expect(screen.queryByRole('button', { name: '自动跟进' })).toBeNull()
  })
})
