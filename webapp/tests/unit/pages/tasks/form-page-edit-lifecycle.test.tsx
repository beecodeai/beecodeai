import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskFormPage } from '@/pages/tasks/form-page.js'
import { useAgentStore } from '@/services/agent-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'
import { useTeamStore } from '@/services/team-store.js'

const mocks = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}))

vi.mock('sonner', () => ({ toast: mocks.toast }))
vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () => ({ user: { id: 1 } }),
}))
vi.mock('@/components/tasks/task-message-editor.js', () => ({
  TaskMessageEditor: ({
    text,
    onTextChange,
  }: {
    text: string
    onTextChange: (v: string) => void
  }) => (
    <textarea
      placeholder="详细描述你的任务..."
      value={text}
      onChange={(e) => onTextChange(e.target.value)}
    />
  ),
}))
vi.mock('@/components/tasks/recurring-settings.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/tasks/recurring-settings.js')>()
  return { ...original, RecurringSettings: () => <div data-testid="recurring" /> }
})
vi.mock('@/components/tasks/task-credential-card.js', () => ({ TaskCredentialCard: () => null }))
vi.mock('@/components/tasks/task-owner-sheet.js', () => ({
  TaskOwnerSheet: () => null,
  selectOwnerCandidates: () => [],
}))
vi.mock('@/components/tasks/set-parent-picker.js', () => ({ SetParentPicker: () => null }))

const task = {
  id: 5,
  repoId: 1,
  teamId: 1,
  title: '任务标题',
  description: '任务描述',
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
  ownerUserId: 1,
  watching: false,
  recurrenceRule: null,
  dtstart: null,
  nextRunAt: null,
  lastTriggeredAt: null,
  recurringAgentIds: [],
} as never

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/home/tasks/5/edit']}>
      <Routes>
        <Route path="/home/tasks/:id/edit" element={<TaskFormPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

function updateTask(patch: Record<string, unknown>) {
  act(() => {
    useTaskStore.setState(
      (state) =>
        ({
          taskById: { ...state.taskById, 5: { ...state.taskById[5], ...patch } },
        }) as never,
    )
  })
}

describe('任务编辑页生命周期变化', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTaskStore.setState({ taskById: { 5: task }, eventLogs: { 5: [] } } as never)
    useTeamStore.setState({ teams: [{ id: 1, name: '团队一' }], loaded: true } as never)
    useRepoStore.setState({ repos: [{ id: 1, name: '库一', teamId: 1 }], loaded: true } as never)
    useAgentStore.setState({ agents: [] } as never)
    useSessionStore.setState({ loadedTaskIds: { 5: true }, sessionIdsByTask: { 5: [] } } as never)
  })

  it('阶段变化不应丢未保存标题/描述，也不提示', () => {
    renderPage()
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: '我的标题' },
    })
    fireEvent.change(screen.getByPlaceholderText('详细描述你的任务...'), {
      target: { value: '我的描述' },
    })

    updateTask({ workflowStage: 'developing' })

    expect(screen.getByDisplayValue('我的标题')).toBeInTheDocument()
    expect(screen.getByDisplayValue('我的描述')).toBeInTheDocument()
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('待办被关闭时切只读并提示', () => {
    renderPage()
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: '我的标题' },
    })

    updateTask({ status: 'closed' })

    expect(screen.getByText('已关闭')).toBeInTheDocument()
    expect(mocks.toast).toHaveBeenCalledWith('任务状态已更新，编辑表单已关闭')
  })

  it('待办被分配 Agent 后回到待办，不复活旧草稿', () => {
    renderPage()
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: '我的标题' },
    })

    updateTask({ agentIds: [1] })
    expect(screen.queryByPlaceholderText('输入任务标题...')).toBeNull()
    expect(mocks.toast).toHaveBeenCalledWith('任务状态已更新，编辑表单已关闭')

    updateTask({ agentIds: [], title: '远端标题', workflowStage: 'developing' })
    expect(screen.getByDisplayValue('远端标题')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('我的标题')).toBeNull()
  })

  it('进行中改标题时阶段变化，弹窗和输入都保留', () => {
    updateTask({ agentIds: [1] })
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '新标题' } })

    updateTask({ workflowStage: 'developing' })

    expect(screen.getByRole('dialog', { name: '编辑任务标题' })).toBeInTheDocument()
    expect(screen.getByDisplayValue('新标题')).toBeInTheDocument()
  })

  it.each([
    ['已关闭', { status: 'closed' }],
    ['进行中', { agentIds: [1] }],
  ])('直接打开%s任务不提示', async (label, patch) => {
    updateTask(patch)
    renderPage()

    await waitFor(() => expect(screen.getByText(label)).toBeInTheDocument())
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('进行中标题弹窗打开时移至待办，弹窗关闭、表单展示最新 task、不提示', () => {
    updateTask({ agentIds: [1] })
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '新标题' } })

    updateTask({ agentIds: [] })

    expect(screen.queryByRole('dialog', { name: '编辑任务标题' })).toBeNull()
    expect(screen.getByPlaceholderText('输入任务标题...')).toHaveValue('任务标题')
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('本页永久关闭重复任务时，关闭途中的普通更新不吞抑制标记，只保留一条成功提示', async () => {
    updateTask({ isRecurring: true })
    const closeTask = vi.fn(async () => {
      // 关闭请求未返回时，评论 / 事件刷新带来一次普通任务更新。
      updateTask({ updatedAt: 2 })
      await new Promise((resolve) => setTimeout(resolve, 0))
      updateTask({ status: 'closed' })
    })
    useTaskStore.setState({ closeTask } as never)
    renderPage()

    fireEvent.click(screen.getByRole('button', { name: '永久关闭' }))
    const dialog = await screen.findByRole('dialog', { name: '永久关闭' })
    fireEvent.click(within(dialog).getByRole('button', { name: '永久关闭' }))

    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('已永久关闭'))
    expect(mocks.toast).not.toHaveBeenCalledWith('任务状态已更新，编辑表单已关闭')
  })
})
