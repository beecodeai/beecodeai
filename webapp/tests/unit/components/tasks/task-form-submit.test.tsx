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

describe('TaskForm submit', () => {
  it('ignores repeated submit events while the create request is in flight', async () => {
    let finish!: () => void
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    render(
      <TaskForm availableRepos={[{ id: 'repo' } as RepoConfig]} agents={[]} onSubmit={onSubmit} />,
    )
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: 'Task' },
    })
    const button = await screen.findByRole('button', { name: '创建任务' })
    await waitFor(() => expect(button).toBeEnabled())

    fireEvent.click(button)
    fireEvent.click(button)

    expect(onSubmit).toHaveBeenCalledOnce()
    finish()
  })
})
