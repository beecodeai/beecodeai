import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskFormPage } from '@/pages/tasks/form-page.js'
import { resetCreateTaskDraftStoresForTest } from '@/services/create-task-draft-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useTeamStore } from '@/services/team-store.js'

vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () => ({ user: { id: 1 } }),
}))

vi.mock('@/components/tasks/task-message-editor.js', () => ({
  TaskMessageEditor: ({
    text,
    onTextChange,
  }: {
    text: string
    onTextChange: (value: string) => void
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
  return {
    ...original,
    RecurringSettings: ({
      state,
      onChange,
    }: {
      state: Record<string, unknown>
      onChange: (next: Record<string, unknown>) => void
    }) => (
      <button
        type="button"
        onClick={() =>
          onChange({ ...state, isRecurring: true, triggerMode: 'manual', recurringAgentId: 1 })
        }
      >
        重复任务开关
      </button>
    ),
    validateRecurringState: () => null,
  }
})

const teams = [{ id: 1, name: '团队一' }] as never
const repos = [
  { id: 1, name: '库一', teamId: 1, repoType: 'builtin_gitea', gitUrl: 'x', pinnedAt: null },
] as never

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/home/tasks/create']}>
      <Routes>
        <Route path="/home/tasks/create" element={<TaskFormPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('TaskFormPage 后台刷新', () => {
  beforeEach(() => {
    resetCreateTaskDraftStoresForTest()
    localStorage.clear()
    useTeamStore.setState({ teams, loading: false, loaded: true } as never)
    useRepoStore.setState({ repos, loading: false, loaded: true } as never)
  })

  it('数据已加载后，后台刷新不卸载表单，草稿之外的表单配置也不丢', () => {
    renderPage()
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: '我的标题' },
    })
    fireEvent.change(screen.getByPlaceholderText('详细描述你的任务...'), {
      target: { value: '我的描述' },
    })
    fireEvent.click(screen.getByText('重复任务开关'))
    expect(screen.getByText('任务凭证')).toBeInTheDocument()

    // 回前台/重连触发 refreshAppData()：fetchRepos/fetchTeams 把 loading 置 true。
    act(() => {
      useTeamStore.setState({ loading: true } as never)
      useRepoStore.setState({ loading: true } as never)
    })

    // 表单没有被换成加载态：标题、描述、重复任务配置（草稿里没有）都还在。
    expect(screen.queryByText('加载中…')).toBeNull()
    expect(screen.getByDisplayValue('我的标题')).toBeInTheDocument()
    expect(screen.getByDisplayValue('我的描述')).toBeInTheDocument()
    expect(screen.getByText('任务凭证')).toBeInTheDocument()
  })
})
