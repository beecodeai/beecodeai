import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef, type ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskForm, type TaskFormHandle } from '@/components/tasks/task-form.js'
import { consumeOverlayBack } from '@/navigation/overlay-back'
import {
  getCreateTaskDraftStore,
  resetCreateTaskDraftStoresForTest,
} from '@/services/create-task-draft-store.js'
import type { RepoConfig } from '@/services/repo-store.js'
import type { TeamConfig } from '@/services/team-store.js'

vi.mock('@/components/tasks/task-message-editor.js', () => ({
  TaskMessageEditor: (props: {
    text: string
    onTextChange: (text: string) => void
    attachments: { name: string }[]
  }) => (
    <div>
      <textarea
        aria-label="description"
        value={props.text}
        onChange={(event) => props.onTextChange(event.target.value)}
      />
      <div data-testid="attachment-names">{props.attachments.map((att) => att.name).join(',')}</div>
    </div>
  ),
}))
vi.mock('@/components/tasks/recurring-settings.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/tasks/recurring-settings.js')>()
  return { ...original, RecurringSettings: () => <div /> }
})
vi.mock('@/components/team-picker.js', () => ({ TeamPicker: () => null }))

const scope = 'test:1'
const key = `beecodeai:createTaskDraft:${scope}`
const teams = [
  { id: 1, name: '团队一' },
  { id: 2, name: '团队二' },
] as unknown as TeamConfig[]
const repos = [
  { id: 1, name: '库一', teamId: 1 },
  { id: 2, name: '库二A', teamId: 2 },
  { id: 3, name: '库二B', teamId: 2 },
] as unknown as RepoConfig[]

function renderForm(ui: ReactNode) {
  return render(<MemoryRouter initialEntries={['/home/tasks/create']}>{ui}</MemoryRouter>)
}

function stored() {
  const raw = localStorage.getItem(key)
  return raw === null ? null : JSON.parse(raw)
}

describe('TaskForm 草稿', () => {
  beforeEach(() => {
    localStorage.clear()
    window.history.replaceState(null, '', '/home/tasks/create')
    resetCreateTaskDraftStoresForTest()
  })

  it('恢复标题/描述/附件/团队库；输入变化同步写草稿', async () => {
    const store = getCreateTaskDraftStore(scope)
    store.getState().setDraft({
      title: '恢复的标题',
      description: '恢复的描述',
      teamId: 2,
      repoId: 3,
      attachments: [
        {
          id: 'att',
          contentRef: 'mention://attachment/att.pdf',
          name: '说明.pdf',
          size: 120,
          type: 'file',
          status: 'ready',
        },
      ],
    })

    renderForm(
      <TaskForm
        draftStore={store}
        initialDraft={store.getState()}
        repos={repos}
        teams={teams}
        agents={[]}
        onSubmit={vi.fn()}
      />,
    )

    expect(screen.getByPlaceholderText('输入任务标题...')).toHaveValue('恢复的标题')
    expect(screen.getByLabelText('description')).toHaveValue('恢复的描述')
    expect(screen.getByTestId('attachment-names')).toHaveTextContent('说明.pdf')
    expect(screen.getByRole('button', { name: '团队二' })).toHaveClass('bg-foreground')
    expect(screen.getByRole('button', { name: '库二B' })).toHaveClass('bg-foreground')

    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: '新标题' },
    })
    await waitFor(() => expect(store.getState().title).toBe('新标题'))
    expect(stored().state.title).toBe('新标题')
  })

  it('换团队/库后草稿记住新值，重建 store 读到的是新值', async () => {
    const store = getCreateTaskDraftStore(scope)
    store.getState().setDraft({
      title: '标题',
      description: '',
      teamId: 1,
      repoId: 1,
      attachments: [],
    })
    renderForm(
      <TaskForm
        draftStore={store}
        initialDraft={store.getState()}
        repos={repos}
        teams={teams}
        agents={[]}
        onSubmit={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '团队二' }))
    await waitFor(() => expect(store.getState().teamId).toBe(2))
    await waitFor(() => expect(store.getState().repoId).toBe(2))

    fireEvent.click(screen.getByRole('button', { name: '库二B' }))
    await waitFor(() => expect(store.getState().repoId).toBe(3))

    resetCreateTaskDraftStoresForTest()
    const reloaded = getCreateTaskDraftStore(scope)
    expect(reloaded.getState().teamId).toBe(2)
    expect(reloaded.getState().repoId).toBe(3)
  })

  it('草稿里的库已归档：不自动换库，也不把回退值写回草稿', async () => {
    const store = getCreateTaskDraftStore(scope)
    store.getState().setDraft({
      title: '标题',
      description: '',
      teamId: 2,
      repoId: 3,
      attachments: [],
    })
    const archivedRepos = [repos[0], repos[1], { ...repos[2], archivedAt: 100 } as RepoConfig]
    renderForm(
      <TaskForm
        draftStore={store}
        initialDraft={store.getState()}
        repos={archivedRepos}
        teams={teams}
        agents={[]}
        onSubmit={vi.fn()}
      />,
    )

    // 同团队还有可用库（库二A），但不能替用户静默改选
    expect(screen.getByRole('button', { name: '库二A' })).not.toHaveClass('bg-foreground')
    // 草稿仍指向原库（已归档），没有改成库二A
    await waitFor(() => expect(store.getState().repoId).toBe(3))
    expect(stored().state.repoId).toBe(3)
    // 未选库 → 创建按钮不可用
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled()
  })

  it('有内容返回：保留不动草稿', async () => {
    const store = getCreateTaskDraftStore(scope)
    store.getState().setDraft({
      title: '未提交的标题',
      description: '',
      teamId: 1,
      repoId: 1,
      attachments: [],
    })
    const ref = createRef<TaskFormHandle>()
    renderForm(
      <TaskForm
        ref={ref}
        draftStore={store}
        initialDraft={store.getState()}
        repos={repos}
        teams={teams}
        agents={[]}
        onSubmit={vi.fn()}
      />,
    )

    await act(async () => {
      ref.current?.requestLeave()
    })
    expect(await screen.findByText('保留当前内容？')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '保留' }))

    await waitFor(() => expect(localStorage.getItem(key)).not.toBeNull())
    expect(stored().state.title).toBe('未提交的标题')
  })

  it('有内容返回：不保留清草稿', async () => {
    const store = getCreateTaskDraftStore(scope)
    store.getState().setDraft({
      title: '未提交的标题',
      description: '',
      teamId: 1,
      repoId: 1,
      attachments: [],
    })
    const ref = createRef<TaskFormHandle>()
    renderForm(
      <TaskForm
        ref={ref}
        draftStore={store}
        initialDraft={store.getState()}
        repos={repos}
        teams={teams}
        agents={[]}
        onSubmit={vi.fn()}
      />,
    )

    await act(async () => {
      ref.current?.requestLeave()
    })
    fireEvent.click(await screen.findByRole('button', { name: '不保留' }))

    await waitFor(() => expect(localStorage.getItem(key)).toBeNull())
    expect(store.getState().title).toBe('')
  })

  it('有内容返回：Android 返回取消，留在本页', async () => {
    const store = getCreateTaskDraftStore(scope)
    store.getState().setDraft({
      title: '未提交的标题',
      description: '',
      teamId: 1,
      repoId: 1,
      attachments: [],
    })
    const ref = createRef<TaskFormHandle>()
    renderForm(
      <TaskForm
        ref={ref}
        draftStore={store}
        initialDraft={store.getState()}
        repos={repos}
        teams={teams}
        agents={[]}
        onSubmit={vi.fn()}
      />,
    )

    await act(async () => {
      ref.current?.requestLeave()
    })
    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })

    await waitFor(() => expect(localStorage.getItem(key)).not.toBeNull())
    expect(store.getState().title).toBe('未提交的标题')
    expect(screen.getByPlaceholderText('输入任务标题...')).toHaveValue('未提交的标题')
  })
})
