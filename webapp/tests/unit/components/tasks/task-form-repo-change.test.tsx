import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TaskForm } from '@/components/tasks/task-form.js'
import type { RepoConfig } from '@/services/repo-store.js'

vi.mock('@/components/tasks/task-message-editor.js', () => ({
  TaskMessageEditor: () => <div />,
}))
vi.mock('@/components/tasks/recurring-settings.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/tasks/recurring-settings.js')>()
  return { ...original, RecurringSettings: () => <div /> }
})

const repos = [
  { id: 1, name: '库一' },
  { id: 2, name: '库二' },
] as RepoConfig[]

describe('TaskForm 代码库更换', () => {
  it('从未开始：可选，选中后随保存提交新的 repoId', async () => {
    const onSubmit = vi.fn(async () => undefined)
    render(
      <TaskForm
        availableRepos={repos}
        agents={[]}
        initialData={{ title: '任务', repoId: 1 }}
        isEdit
        repoEditable
        onSubmit={onSubmit}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '库二' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ repoId: 2 })
  })

  it('已开始：只读展示当前库并给出原因', () => {
    render(
      <TaskForm
        availableRepos={repos}
        agents={[]}
        initialData={{ title: '任务', repoId: 1 }}
        isEdit
        repoEditable={false}
        repoLockReason="任务已开始，代码库不可更换；如需更换请新建任务"
        onSubmit={async () => undefined}
      />,
    )

    expect(screen.queryByRole('button', { name: '库二' })).toBeNull()
    expect(screen.getByText('任务已开始，代码库不可更换；如需更换请新建任务')).toBeTruthy()
    expect(screen.getByText('库一')).toBeTruthy()
  })

  it('加载中：展示加载态且不可选', () => {
    render(
      <TaskForm
        availableRepos={repos}
        agents={[]}
        initialData={{ title: '任务', repoId: 1 }}
        isEdit
        repoEditable={false}
        repoLoading
        onSubmit={async () => undefined}
      />,
    )

    expect(screen.getByText('加载中…')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '库二' })).toBeNull()
  })
})
