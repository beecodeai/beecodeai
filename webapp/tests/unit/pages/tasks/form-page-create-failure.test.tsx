import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskFormPage } from '@/pages/tasks/form-page.js'
import { resetCreateTaskDraftStoresForTest } from '@/services/create-task-draft-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useTaskStore } from '@/services/task-store.js'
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
      aria-label="description"
      value={text}
      onChange={(event) => onTextChange(event.target.value)}
    />
  ),
}))

vi.mock('@/components/tasks/recurring-settings.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/tasks/recurring-settings.js')>()
  return { ...original, RecurringSettings: () => <div /> }
})

vi.mock('@/components/team-picker.js', () => ({ TeamPicker: () => null }))

const teams = [{ id: 1, name: '团队一' }] as never
const repos = [
  { id: 1, name: '库一', teamId: 1, repoType: 'builtin_gitea', gitUrl: 'x', pinnedAt: null },
] as never

describe('TaskFormPage 创建失败', () => {
  beforeEach(() => {
    // 失败路径会 console.error 原始错误，测试里静音即可，避免刷测试输出
    vi.spyOn(console, 'error').mockImplementation(() => {})
    resetCreateTaskDraftStoresForTest()
    localStorage.clear()
    window.history.replaceState(null, '', '/home/tasks/create')
    useTeamStore.setState({ teams, loading: false, loaded: true } as never)
    useRepoStore.setState({ repos, loading: false, loaded: true } as never)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('停在创建页显示错误，守卫没有被绕过', async () => {
    useTaskStore.setState({
      addTask: vi.fn().mockRejectedValue(new Error('创建失败：服务器错误')),
    } as never)
    render(
      <MemoryRouter initialEntries={['/home/tasks/create']}>
        <Routes>
          <Route path="/home/tasks/create" element={<TaskFormPage />} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: '失败任务' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建任务', exact: true }))

    // 失败不跳转：停在创建页并显示错误
    expect(await screen.findByText('创建失败：服务器错误')).toBeInTheDocument()
    expect(screen.getByDisplayValue('失败任务')).toBeInTheDocument()

    // 守卫仍在：返回仍弹「保留当前内容？」
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(await screen.findByText('保留当前内容？')).toBeInTheDocument()
  })
})
