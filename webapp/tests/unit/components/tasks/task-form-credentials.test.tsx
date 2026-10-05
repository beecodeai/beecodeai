import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TaskForm } from '@/components/tasks/task-form.js'
import type { RepoConfig } from '@/services/repo-store.js'

const candidates = vi.hoisted(() => ({
  items: [{ id: 10, label: 'auto10', tag: '库一' }],
  autoIds: [10],
  loaded: true,
}))

vi.mock('@/components/tasks/task-message-editor.js', () => ({ TaskMessageEditor: () => <div /> }))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))
vi.mock('@/components/tasks/use-credential-candidates.js', () => ({
  useCredentialCandidates: () => candidates,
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
      <button type="button" onClick={() => onChange({ ...state, isRecurring: true })}>
        重复任务开关
      </button>
    ),
  }
})

const REPOS = [{ id: 1, name: '库一' }] as unknown as RepoConfig[]

describe('TaskForm credential row', () => {
  it('shows the credential row only for recurring tasks, defaulting to the repo auto set', () => {
    render(<TaskForm availableRepos={REPOS} agents={[]} onSubmit={vi.fn()} />)
    expect(screen.queryByText('任务凭证')).toBeNull()

    fireEvent.click(screen.getByText('重复任务开关'))
    expect(screen.getByText('任务凭证')).toBeInTheDocument()
    expect(screen.getByText('auto10')).toBeInTheDocument()
    expect(screen.getAllByText('库一').length).toBeGreaterThan(0)
    expect(screen.getByText('+ 添加凭证')).toBeInTheDocument()
    expect(screen.getByText('凭证随重复实例沿用。')).toBeInTheDocument()
  })
})
