import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskForm } from '@/components/tasks/task-form.js'
import type { RepoConfig } from '@/services/repo-store.js'
import type { TeamConfig } from '@/services/team-store.js'

const storeMocks = vi.hoisted(() => ({ refreshCredentials: vi.fn() }))
vi.mock('@/services/credential-store.js', () => ({
  useCredentialStore: { getState: () => ({ refreshCredentials: storeMocks.refreshCredentials }) },
}))

const candidates = vi.hoisted(() => ({
  items: [
    { id: 10, label: 'auto10', tag: '库一' },
    { id: 20, label: 'v6 发布密钥', tag: '团队一' },
  ],
  groups: [
    {
      key: 'team:1',
      title: '当前团队 · 团队一',
      items: [
        { id: 10, label: 'auto10' },
        { id: 20, label: 'v6 发布密钥' },
      ],
    },
  ],
  autoIds: [10],
  loaded: true,
  error: null as string | null,
}))

vi.mock('@/components/tasks/task-message-editor.js', () => ({ TaskMessageEditor: () => <div /> }))
// stub：只关心分组、置灰和「点一条即加入」，不渲染真实浮层。
vi.mock('@/components/picker-modal.js', () => ({
  PickerModal: (props: {
    visible: boolean
    groups: Array<{ key: string; items: Array<{ id: number; label: string; disabled?: boolean }> }>
    emptyText?: string
    emptyAction?: { label: string; onClick: () => void }
    onSelect?: (item: { id: number; label: string }) => void
  }) =>
    props.visible ? (
      <div data-testid="picker">
        {props.groups.flatMap((group) =>
          group.items.map((item) => (
            <button
              key={String(item.id)}
              type="button"
              disabled={item.disabled}
              onClick={() => props.onSelect?.(item)}
            >
              {item.label}
              {item.disabled ? ' 已添加' : ''}
            </button>
          )),
        )}
        {props.groups.length === 0 && <div>{props.emptyText}</div>}
        {props.groups.length === 0 && props.emptyAction && (
          <button type="button" onClick={props.emptyAction.onClick}>
            {props.emptyAction.label}
          </button>
        )}
      </div>
    ) : null,
}))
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

const DEFAULT_GROUPS = [
  {
    key: 'team:1',
    title: '当前团队 · 团队一',
    items: [
      { id: 10, label: 'auto10' },
      { id: 20, label: 'v6 发布密钥' },
    ],
  },
]

function renderForm(onSubmit = vi.fn(), onCreateCredential?: () => void) {
  return render(
    <TaskForm
      repos={REPOS}
      teams={TEAMS}
      agents={[]}
      onSubmit={onSubmit}
      onCreateCredential={onCreateCredential}
    />,
  )
}

describe('TaskForm credential row', () => {
  beforeEach(() => {
    candidates.groups = DEFAULT_GROUPS
    candidates.loaded = true
    candidates.error = null
  })

  it('shows the credential row only for recurring tasks, defaulting to the repo auto set', () => {
    renderForm()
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
    const first = renderForm(onSubmit)
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), { target: { value: 'T1' } })
    fireEvent.click(screen.getByText('重复任务开关'))
    await screen.findByText('auto10')
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]?.credentialIds).toBeUndefined()
    first.unmount()

    onSubmit.mockClear()
    renderForm(onSubmit)
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), { target: { value: 'T2' } })
    fireEvent.click(screen.getByText('重复任务开关'))
    await screen.findByText('auto10')
    fireEvent.click(screen.getByRole('button', { name: '移除 auto10' }))
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]?.credentialIds).toEqual([])
  })

  it('候选加载失败时弹层显示失败与重试，不显示成「暂无可用凭证」', async () => {
    candidates.groups = []
    candidates.error = '网络错误'
    renderForm()
    fireEvent.click(screen.getByText('重复任务开关'))
    await screen.findByText('auto10')

    fireEvent.click(screen.getByText('+ 添加凭证'))
    expect(screen.getByText('凭证加载失败')).toBeInTheDocument()
    expect(screen.queryByText('暂无可用凭证')).toBeNull()
    fireEvent.click(screen.getByText('重试'))
    expect(storeMocks.refreshCredentials).toHaveBeenCalled()
  })

  it('一个凭证都没有时给「去凭证页新建」并回调', async () => {
    candidates.groups = []
    candidates.error = null
    const onCreateCredential = vi.fn()
    renderForm(vi.fn(), onCreateCredential)
    fireEvent.click(screen.getByText('重复任务开关'))
    await screen.findByText('auto10')

    fireEvent.click(screen.getByText('+ 添加凭证'))
    expect(screen.getByText('暂无可用凭证')).toBeInTheDocument()
    fireEvent.click(screen.getByText('去凭证页新建'))
    expect(onCreateCredential).toHaveBeenCalled()
  })

  it('选择凭证是单选：已选置灰，点一条即加入 chip', async () => {
    renderForm()
    fireEvent.click(screen.getByText('重复任务开关'))
    await screen.findByText('auto10')

    fireEvent.click(screen.getByText('+ 添加凭证'))
    expect(screen.getByRole('button', { name: 'auto10 已添加' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'v6 发布密钥' }))

    expect(await screen.findByText('v6 发布密钥')).toBeInTheDocument()
    expect(screen.queryByTestId('picker')).toBeNull()
  })

  it('keeps a user-edited credential selection when the credential list refreshes', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    candidates.autoIds = [10]
    const view = renderForm(onSubmit)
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
