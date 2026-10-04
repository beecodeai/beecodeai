import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TaskForm } from '@/components/tasks/task-form.js'
import type { RepoConfig } from '@/services/repo-store.js'

vi.mock('@/components/tasks/task-message-editor.js', () => ({
  TaskMessageEditor: ({ disabled }: { disabled?: boolean }) => (
    <div data-testid="editor" data-disabled={disabled ? 'true' : 'false'} />
  ),
}))
vi.mock('@/components/tasks/recurring-settings.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/tasks/recurring-settings.js')>()
  return { ...original, RecurringSettings: () => <div /> }
})

const repos = [{ id: 'repo' } as RepoConfig]

function renderForm(descriptionLockReason?: string) {
  return render(
    <TaskForm
      availableRepos={repos}
      agents={[]}
      initialData={{ title: '任务标题', description: '任务描述', repoId: 1 }}
      isEdit
      onSubmit={async () => undefined}
      {...(descriptionLockReason ? { descriptionLockReason } : {})}
    />,
  )
}

describe('TaskForm description lock', () => {
  it('keeps the description editable when there is no lock reason', () => {
    renderForm()
    expect(screen.getByTestId('editor').dataset.disabled).toBe('false')
    expect(screen.queryByText(/描述不可修改/)).toBeNull()
  })

  it('disables the description and shows the reason when locked', () => {
    renderForm('任务已开始运行，描述不可修改；如需变更请在任务评论中说明')
    expect(screen.getByTestId('editor').dataset.disabled).toBe('true')
    expect(
      screen.getByText('任务已开始运行，描述不可修改；如需变更请在任务评论中说明'),
    ).toBeTruthy()
  })
})
