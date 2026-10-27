import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TaskForm } from '@/components/tasks/task-form.js'
import type { RepoConfig } from '@/services/repo-store.js'
import type { TeamConfig } from '@/services/team-store.js'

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
      <button
        type="button"
        onClick={() =>
          onChange({ ...state, isRecurring: true, triggerMode: 'manual', recurringAgentId: 1 })
        }
      >
        重复任务开关
      </button>
    ),
    // 提交路径不关心重复配置校验细节
    validateRecurringState: () => null,
  }
})

const REPOS = [{ id: 1, name: '库一', teamId: 1 }] as unknown as RepoConfig[]
const TEAMS = [{ id: 1, name: '团队一' }] as unknown as TeamConfig[]

describe('TaskForm credential row', () => {
  it('shows the credential row only for recurring tasks, defaulting to the repo auto set', () => {
    render(<TaskForm repos={REPOS} teams={TEAMS} agents={[]} onSubmit={vi.fn()} />)
    expect(screen.queryByText('任务凭证')).toBeNull()

    fireEvent.click(screen.getByText('重复任务开关'))
    expect(screen.getByText('任务凭证')).toBeInTheDocument()
    expect(screen.getByText('auto10')).toBeInTheDocument()
    expect(screen.getAllByText('库一').length).toBeGreaterThan(0)
    expect(screen.getByText('+ 添加凭证')).toBeInTheDocument()
    expect(screen.getByText('凭证随重复实例沿用。')).toBeInTheDocument()
  })

  it('omits credentialIds unless the user changes the selection, otherwise sends the changed set', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    const first = render(<TaskForm repos={REPOS} teams={TEAMS} agents={[]} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), { target: { value: 'T1' } })
    fireEvent.click(screen.getByText('重复任务开关'))
    await screen.findByText('auto10')
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]?.credentialIds).toBeUndefined()
    first.unmount()

    onSubmit.mockClear()
    render(<TaskForm repos={REPOS} teams={TEAMS} agents={[]} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), { target: { value: 'T2' } })
    fireEvent.click(screen.getByText('重复任务开关'))
    await screen.findByText('auto10')
    fireEvent.click(screen.getByRole('button', { name: '移除 auto10' }))
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]?.credentialIds).toEqual([])
  })

  it('keeps a user-edited credential selection when the credential list refreshes', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    candidates.autoIds = [10]
    const view = render(<TaskForm repos={REPOS} teams={TEAMS} agents={[]} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), { target: { value: 'T3' } })
    fireEvent.click(screen.getByText('重复任务开关'))
    await screen.findByText('auto10')
    fireEvent.click(screen.getByRole('button', { name: '移除 auto10' }))
    expect(screen.queryByText('auto10')).toBeNull()

    // 回前台/重连走 refreshAppData()：凭证被强制重拉，内容相同但数组是新的。
    candidates.autoIds = [10]
    view.rerender(<TaskForm repos={REPOS} teams={TEAMS} agents={[]} onSubmit={onSubmit} />)

    expect(screen.queryByText('auto10')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]?.credentialIds).toEqual([])
  })
})
