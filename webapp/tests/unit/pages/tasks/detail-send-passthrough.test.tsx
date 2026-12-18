/**
 * TaskDetail 发送链路透传回归。
 *
 * TaskInputBar 的 onSend 是三参（content, workflowAction, agentChanges），
 * detail.tsx 的 handleSendAndScroll wrapper 必须把第三参透传给
 * useTaskDetailActions.handleSend —— 曾因 wrapper 只收两参导致
 * agentChanges 被静默丢弃（Boss 验收实错）。本文件用真实
 * TaskDetail 页面 + 真实 TaskInputBar/Sheet/Hook，只在最外围 mock，
 * 断言 addComment 收到的完整参数。
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskConfig } from '@/lib/schemas/task-events'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'
import { useTaskDraftStore } from '@/services/task-draft-store'

const addComment = vi.fn()

vi.mock('@/pages/tasks/task-virtual-list', () => ({
  TaskVirtualList: () => <div data-testid="taskList" />,
}))
vi.mock('@/components/markdown/markdown-renderer.js', () => ({
  MarkdownRenderer: () => <div />,
}))
vi.mock('@/components/page-layout', () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/components/tasks/agent-button-row', () => ({
  AgentButtonRow: () => <div />,
}))
vi.mock('@/components/tasks/task-detail-header', () => ({
  TaskDetailHeader: () => <div />,
}))
vi.mock('@/components/tasks/pull-request-detail-sheet', () => ({
  PullRequestDetailSheet: () => null,
}))
vi.mock('@/components/tasks/task-attachment-preview', () => ({
  TaskAttachmentPreview: () => null,
}))
vi.mock('@/lib/performance-profiler', () => ({
  PerformanceProfiler: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@/components/mention-editor.js', () => {
  const React = require('react')
  const MockMentionEditor = React.forwardRef<unknown, Record<string, unknown>>(
    function MockMentionEditor({ content, onChange }: Record<string, unknown>, ref) {
      React.useImperativeHandle(ref, () => ({
        insertMention: () => {},
        focus: () => {},
        consumeMentionTrigger: () => {},
      }))
      return React.createElement('textarea', {
        'data-testid': 'passthrough-editor',
        defaultValue: content as string,
        onChange: (e: { target: { value: string } }) =>
          (onChange as (v: string) => void)?.(e.target.value),
      })
    },
  )
  return { MentionEditor: MockMentionEditor }
})

const taskStore = {
  taskById: {} as Record<string, TaskConfig>,
  eventLogs: {} as Record<string, unknown[]>,
  sending: false,
  loadTask: vi.fn(),
  markAsRead: vi.fn(),
  setOpenDetailTaskId: vi.fn(),
}
vi.mock('@/services/task-store', () => ({
  useTaskStore: () => ({
    ...taskStore,
    addComment,
    removeOptimisticComment: vi.fn(),
    closeTask: vi.fn(),
    reopenTask: vi.fn(),
    triggerTask: vi.fn(),
    updateAutoFollowUp: vi.fn(),
    setPinned: vi.fn(),
  }),
}))
vi.mock('@/services/session-store', () => ({
  useSessionStore: (selector?: (state: unknown) => unknown) => {
    const state = { fetchSessions: vi.fn(), sessionIdsByTask: {}, loadedTaskIds: {} }
    return selector ? selector(state) : state
  },
}))
vi.mock('@/services/agent-store', () => ({
  useAgentStore: (selector?: (state: unknown) => unknown) => {
    const state = {
      agents: [
        { id: 1, computerId: 1, name: 'Agent 1', providerId: null, builtinModel: '' },
        { id: 2, computerId: 1, name: 'Agent 2', providerId: null, builtinModel: '' },
      ],
      fetchAgents: vi.fn(),
    }
    return selector ? selector(state) : state
  },
  isEligibleAgent: () => true,
}))
vi.mock('@/services/computer-store', () => ({
  useComputerStore: (selector: (state: unknown) => unknown) => selector({ computers: [] }),
}))
vi.mock('@/services/provider-store', () => ({
  useProviderStore: (selector: (state: unknown) => unknown) => selector({ providers: [] }),
}))
vi.mock('@/services/repo-store', () => ({
  useRepoStore: Object.assign(
    (selector: (state: unknown) => unknown) => selector({ repos: [], getRepo: () => undefined }),
    { getState: () => ({ fetchRepo: vi.fn().mockResolvedValue(undefined) }) },
  ),
}))

import { TaskDetail } from '@/pages/tasks/detail'

function createTask(id: number): TaskConfig {
  return {
    id,
    repoId: 21,
    title: 'Passthrough',
    description: '',
    status: 'open',
    agentIds: [1, 2],
    pausedAgentIds: [],
    executorAgentId: 1,
    reviewerAgentId: 2,
    workflowStage: 'developing',
    privilegedMode: false,
    lastEventId: 1,
    parentTaskId: null,
    parentTitle: null,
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
}

const AGENT_NAME_ID = 2

function renderDetail(taskId: number) {
  taskStore.taskById = { [taskId]: createTask(taskId) }
  taskStore.eventLogs = { [taskId]: [] }
  render(
    <MemoryRouter initialEntries={[`/home/tasks/${taskId}`]}>
      <Routes>
        <Route path="/home/tasks/:id" element={<TaskDetail />} />
      </Routes>
    </MemoryRouter>,
  )
}

async function stageExecutorChange() {
  fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
  const staged = screen.getByRole('button', { name: `设 Agent ${AGENT_NAME_ID} 为执行者` })
  fireEvent.click(staged)
  fireEvent.click(screen.getByRole('button', { name: '引用 Agent 1' }))
  // jsdom 中 vaul Drawer 不做关闭卸载动画，直接断言 chip 已暂存即可
  expect(screen.getByText(`Agent ${AGENT_NAME_ID} 设为执行者`)).toBeInTheDocument()
}

beforeEach(() => {
  addComment.mockReset().mockResolvedValue({ ok: true })
  taskStore.loadTask.mockReset()
  useTaskDraftStore.setState({ drafts: {} })
})

describe('TaskDetail send passthrough', () => {
  it('加载失败显示错误与重试，不显示「任务不存在」', async () => {
    taskStore.taskById = {}
    taskStore.eventLogs = {}
    taskStore.loadTask.mockRejectedValue(new Error('network down'))
    render(
      <MemoryRouter initialEntries={['/home/tasks/101']}>
        <Routes>
          <Route path="/home/tasks/:id" element={<TaskDetail />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(await screen.findByText('任务加载失败')).toBeInTheDocument()
    expect(screen.getByText('network down')).toBeInTheDocument()
    expect(screen.queryByText('任务不存在')).toBeNull()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })

  it('纯操作发送：wrapper 把 agentChanges 透传到 addComment', async () => {
    renderDetail(101)
    await waitFor(() => expect(screen.getByRole('button', { name: '@ 成员' })).toBeEnabled())

    await stageExecutorChange()
    // eslint-disable-next-line no-console
    // jsdom 中 Drawer 动画不结束，sheet 保持挂载并把输入区置为 aria-hidden，
    // 故发送按钮用 DOM 查询（按钮真实存在于 floating card 内）
    const send = document.querySelector<HTMLButtonElement>('button[title="发送（Ctrl/⌘Enter）"]')
    expect(send).toBeTruthy()
    await act(async () => {
      fireEvent.click(send)
    })

    await waitFor(() => expect(addComment).toHaveBeenCalledTimes(1))
    const params = addComment.mock.calls[0][0] as {
      content: string
      agentChanges?: TaskAgentChange[]
    }
    expect(params.content).toBe('')
    expect(params.agentChanges).toEqual([
      { action: 'assign_role', role: 'executor', toAgentId: AGENT_NAME_ID },
    ])
  })

  it('文字 + 操作发送：content 与 agentChanges 同时到达 addComment', async () => {
    renderDetail(101)
    await waitFor(() => expect(screen.getByRole('button', { name: '@ 成员' })).toBeEnabled())

    await stageExecutorChange()
    fireEvent.change(screen.getByTestId('passthrough-editor'), { target: { value: '交接说明' } })

    await act(async () => {
      fireEvent.click(
        document.querySelector<HTMLButtonElement>('button[title="发送（Ctrl/⌘Enter）"]')!,
      )
    })

    await waitFor(() => expect(addComment).toHaveBeenCalledTimes(1))
    const params = addComment.mock.calls[0][0] as {
      content: string
      agentChanges?: TaskAgentChange[]
    }
    expect(params.content).toBe('交接说明')
    expect(params.agentChanges).toEqual([
      { action: 'assign_role', role: 'executor', toAgentId: AGENT_NAME_ID },
    ])
  })
})
