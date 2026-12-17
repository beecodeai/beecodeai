import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'
import { TaskDetailSettings } from '@/components/tasks/task-detail-settings.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import type { RepoConfig } from '@/services/repo-store.js'
import type { TeamConfig } from '@/services/team-store.js'

const mocks = vi.hoisted(() => {
  const repo = {
    getRepo: () => ({ id: 1, name: '库一' }),
    fetchRepo: vi.fn().mockResolvedValue(undefined),
  }
  return {
    repo,
    users: [] as Array<{ id: number; displayName: string }>,
    repos: [] as RepoConfig[],
    updateTask: vi.fn().mockResolvedValue(undefined),
    setOwner: vi.fn().mockResolvedValue(undefined),
    setWatching: vi.fn().mockResolvedValue(undefined),
    setPinned: vi.fn().mockResolvedValue(undefined),
    closeTask: vi.fn().mockResolvedValue(undefined),
    reopenTask: vi.fn().mockResolvedValue(undefined),
    addComment: vi.fn().mockResolvedValue({ ok: true }),
    fetchSessions: vi.fn().mockResolvedValue(undefined),
    getCredentials: vi.fn().mockResolvedValue({ items: [] }),
    // 默认不返回 client：凭证卡 effect 同步短路，测试无需为无关用例 await 异步加载。
    getClientResult: null as unknown,
    toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }),
  }
})

vi.mock('sonner', () => ({ toast: mocks.toast }))
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => mocks.getClientResult,
}))
vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () => ({ user: { id: 1 } }),
}))
vi.mock('@/services/task-store', () => ({
  useTaskStore: (selector: (state: unknown) => unknown) =>
    selector({
      setOwner: mocks.setOwner,
      setWatching: mocks.setWatching,
      setPinned: mocks.setPinned,
      updateTask: mocks.updateTask,
      closeTask: mocks.closeTask,
      reopenTask: mocks.reopenTask,
      addComment: mocks.addComment,
    }),
}))
vi.mock('@/services/session-store', () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({ fetchSessions: mocks.fetchSessions }),
}))
vi.mock('@/services/repo-store', () => ({
  useRepoStore: Object.assign(
    (selector: (state: unknown) => unknown) => selector({ ...mocks.repo, repos: mocks.repos }),
    { getState: () => ({ ...mocks.repo, repos: mocks.repos }) },
  ),
}))
vi.mock('@/services/user-store', () => ({
  useUserStore: (selector: (state: unknown) => unknown) =>
    selector({
      users: mocks.users,
      getUser: (id: number) => mocks.users.find((user) => user.id === id),
    }),
}))
vi.mock('@/components/tasks/task-message-editor.js', () => ({
  TaskMessageEditor: () => <div data-testid="editor" />,
}))
// RepoPicker 的确认模式：点行只选中，点「保存」才提交（与产品一致）。
vi.mock('@/components/repo-picker.js', () => {
  const RepoPicker = ({
    visible,
    repos,
    onConfirm,
  }: {
    visible: boolean
    repos: Array<{ id: number; name: string }>
    onConfirm?: (id: number) => Promise<string | null>
  }) => {
    const [pending, setPending] = useState<number | null>(null)
    if (!visible) return null
    return (
      <div>
        {repos.map((repo) => (
          <button key={repo.id} type="button" onClick={() => setPending(repo.id)}>
            选择{repo.name}
          </button>
        ))}
        <button
          type="button"
          disabled={pending === null}
          onClick={() => pending !== null && void onConfirm?.(pending)}
        >
          保存
        </button>
      </div>
    )
  }
  return { RepoPicker }
})
vi.mock('@/components/tasks/set-parent-picker.js', () => ({ SetParentPicker: () => null }))
vi.mock('@/components/tasks/task-owner-sheet.js', () => ({
  TaskOwnerSheet: () => null,
  selectOwnerCandidates: () => [],
}))
vi.mock('@/components/tasks/recurring-settings.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/tasks/recurring-settings.js')>()
  return original
})

const REPOS = [
  { id: 1, name: '库一', teamId: 1 },
  { id: 2, name: '库二', teamId: 1 },
] as unknown as RepoConfig[]
const TEAMS = [{ id: 1, name: '团队一' }] as unknown as TeamConfig[]

function task(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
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
    ...overrides,
  }
}

function renderSettings(
  overrides: Partial<TaskConfig> = {},
  props: {
    repoEditable?: boolean
    repoLoading?: boolean
    reposLoading?: boolean
    repoLockReason?: string
    teams?: TeamConfig[]
    repos?: RepoConfig[]
  } = {},
) {
  return render(
    <MemoryRouter>
      <TaskDetailSettings
        task={task(overrides)}
        repoName="库一"
        repos={props.repos ?? REPOS}
        teams={props.teams ?? TEAMS}
        agents={[]}
        repoEditable={props.repoEditable ?? true}
        repoLoading={props.repoLoading ?? false}
        reposLoading={props.reposLoading ?? false}
        {...(props.repoLockReason ? { repoLockReason: props.repoLockReason } : {})}
        activity={{ comments: 12, events: 48 }}
      />
    </MemoryRouter>,
  )
}

describe('TaskDetailSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getClientResult = null
    mocks.getCredentials.mockReset()
    mocks.getCredentials.mockResolvedValue({ items: [] })
  })

  it('待办：代码库行选中后点保存，只提交一次 repoId 与团队', async () => {
    renderSettings()

    fireEvent.click(screen.getByText('代码库').closest('button')!)
    fireEvent.click(screen.getByRole('button', { name: '选择库二' }))
    // 选中只高亮，不发请求
    expect(mocks.updateTask).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledTimes(1))
    expect(mocks.updateTask).toHaveBeenCalledWith(5, { teamId: 1, repoId: 2 })
  })

  it('待办：团队行打开组合选择器，选别的团队的库后保存，一次带团队与库', async () => {
    renderSettings(
      {},
      {
        teams: [...TEAMS, { id: 2, name: '团队二' } as unknown as TeamConfig],
        repos: [...REPOS, { id: 3, name: '库三', teamId: 2 } as unknown as RepoConfig],
      },
    )

    fireEvent.click(screen.getByText('团队').closest('button')!)
    fireEvent.click(screen.getByRole('button', { name: '选择库三' }))
    expect(mocks.updateTask).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledTimes(1))
    expect(mocks.updateTask).toHaveBeenCalledWith(5, { teamId: 2, repoId: 3 })
  })

  it('待办：选择器没选中任何库时保存禁用', () => {
    renderSettings()

    fireEvent.click(screen.getByText('代码库').closest('button')!)
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    expect(mocks.updateTask).not.toHaveBeenCalled()
  })

  it('当前库已归档：卡片照常显示库名，选择器里没有可选库、保存禁用', () => {
    renderSettings(
      {},
      { repos: [{ id: 1, name: '库一', teamId: 1, archivedAt: 10 } as unknown as RepoConfig] },
    )

    // 任务所在库仍显示（用户要知道自己现在在哪）
    expect(screen.getByText('库一', { exact: true })).toBeInTheDocument()
    fireEvent.click(screen.getByText('代码库').closest('button')!)
    // 归档库不可选，列表为空 → 没有可选项可点，保存禁用
    expect(screen.queryByRole('button', { name: '选择库一' })).toBeNull()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    expect(mocks.updateTask).not.toHaveBeenCalled()
  })

  it('待办：任务凭证卡独立展示，移除即时生效、不再随保存提交', async () => {
    const revokeCredential = vi
      .fn()
      .mockResolvedValue({ taskId: 5, credentialId: 11, revoked: true })
    mocks.getClientResult = {
      task: {
        getCredentials: mocks.getCredentials,
        revokeCredential,
      },
      // 凭证卡会用 useCredentialCandidates 拉一次候选
      credential: { list: vi.fn().mockResolvedValue([]) },
    }
    mocks.getCredentials.mockResolvedValue({
      items: [
        {
          id: 11,
          name: '凭证A',
          source: 'personal',
          teamName: null,
          available: true,
          availableReason: null,
        },
      ],
    })
    renderSettings()
    expect(await screen.findByText('凭证A')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '移除' }))
    await waitFor(() =>
      expect(revokeCredential).toHaveBeenCalledWith({ taskId: 5, credentialId: 11 }),
    )
    // 页面已没有大「保存」：凭证移除即时生效，不会随任何保存提交
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
    expect(mocks.updateTask).not.toHaveBeenCalled()
  })

  it('代码库锁定：只读展示当前库，原因走 ⓘ toast 不铺开', () => {
    const reason = '任务已开始，代码库不可更换；如需更换请新建任务'
    renderSettings({}, { repoEditable: false, repoLockReason: reason })

    expect(screen.getByText('库一')).toBeInTheDocument()
    expect(screen.queryByText(reason)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '代码库不可更换说明' }))
    expect(mocks.toast).toHaveBeenCalledWith(reason)
  })

  it('代码库会话加载中：展示加载态', () => {
    renderSettings({}, { repoEditable: false, repoLoading: true })
    expect(screen.getAllByText('加载中…').length).toBeGreaterThanOrEqual(1)
  })

  it('进行中：标题编辑态保存只提交标题，描述只读', async () => {
    renderSettings({ agentIds: [1], executorAgentId: 1, workflowStage: 'developing' })

    expect(screen.queryByTestId('editor')).toBeNull()
    expect(screen.getByText('任务描述')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '新标题' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledWith(5, { title: '新标题' }))
  })

  it('进行中：标题编辑用弹窗，可取消且不提交', async () => {
    renderSettings({ agentIds: [1], executorAgentId: 1 })

    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    expect(await screen.findByRole('dialog', { name: '编辑任务标题' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '编辑任务标题' })).not.toBeInTheDocument(),
    )
    expect(mocks.updateTask).not.toHaveBeenCalled()
  })

  it('进行中：标题下标识行显示状态与编号，描述限高内滚', () => {
    renderSettings({ agentIds: [1], executorAgentId: 1, workflowStage: 'developing' })

    expect(screen.getByText('进行中')).toBeInTheDocument()
    expect(screen.getByText('库一#5')).toBeInTheDocument()
    expect(screen.queryByText('任务引用')).toBeNull()

    const scroll = document.querySelector('[class*="max-h-[40vh]"][class*="overflow-y-auto"]')
    expect(scroll).not.toBeNull()
  })

  it('待办：标题输入框下标识行显示待办与编号，编号全页只一处', () => {
    renderSettings()

    expect(screen.getByText('待办')).toBeInTheDocument()
    expect(screen.getByText('库一#5')).toBeInTheDocument()
    expect(screen.queryByText('任务引用')).toBeNull()
    expect(screen.getAllByText('库一#5')).toHaveLength(1)
  })

  it('已关闭：标识行显示已关闭，无编辑入口', () => {
    renderSettings({ status: 'closed' })

    expect(screen.getByText('已关闭')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull()
  })

  it('进行中：重复任务展示只读配置，非重复任务不展示', () => {
    const { unmount } = renderSettings({
      agentIds: [1],
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: 1000,
    })
    expect(screen.getByText('重复设置')).toBeInTheDocument()
    unmount()

    renderSettings({ agentIds: [1], isRecurring: false })
    expect(screen.queryByText('重复设置')).toBeNull()
  })

  it('已关闭：全只读，关注 / 置顶仍可操作，无重新打开按钮', () => {
    renderSettings({ status: 'closed' })

    expect(screen.queryByRole('button', { name: '重新打开' })).toBeNull()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
    expect(screen.queryByRole('button', { name: '编辑' })).toBeNull()
    expect(screen.getByRole('button', { name: '关注动态' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '置顶' })).toBeInTheDocument()
  })

  it('置顶按钮即时生效', async () => {
    renderSettings({ pinnedAt: null })
    fireEvent.click(screen.getByRole('button', { name: '置顶' }))
    await waitFor(() => expect(mocks.setPinned).toHaveBeenCalledWith(5, true))
  })

  it('进行中：移至待办需确认后提交移除全部 Agent', async () => {
    renderSettings({ agentIds: [1], pausedAgentIds: [2], executorAgentId: 1 })

    fireEvent.click(screen.getByRole('button', { name: '移至待办' }))
    fireEvent.click(await screen.findByRole('button', { name: '确认移至待办' }))

    await waitFor(() =>
      expect(mocks.addComment).toHaveBeenCalledWith({
        taskId: 5,
        content: '',
        agentChanges: [
          { action: 'remove_agent', agentId: 1 },
          { action: 'remove_agent', agentId: 2 },
        ],
      }),
    )
  })
})

describe('TaskDetailSettings 负责人失权', () => {
  it('负责人行显示「{名称} · 已失权」，且没有提示条之类的解释文案', () => {
    mocks.users = [{ id: 1, displayName: '张三' }]
    renderSettings({ ownerAccessDenied: true })

    expect(screen.getByText('张三（我） · 已失权')).toHaveClass('text-amber-700')
    expect(screen.queryByText(/请转交/)).not.toBeInTheDocument()
  })

  it('未失权时负责人行不标记', () => {
    mocks.users = []
    renderSettings()

    expect(screen.queryByText(/已失权/)).not.toBeInTheDocument()
  })
})

describe('TaskDetailSettings 永久关闭确认', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.closeTask.mockResolvedValue(undefined)
  })

  it('点击永久关闭先弹确认，不立即关闭；取消不提交', async () => {
    renderSettings({ isRecurring: true })

    fireEvent.click(screen.getByRole('button', { name: '永久关闭' }))

    const dialog = await screen.findByRole('dialog', { name: '永久关闭' })
    expect(
      within(dialog).getByText(
        '关闭后将停止智能体、清除凭证文件，约 10 分钟后删除任务工作目录，不再生成下一个重复任务。',
      ),
    ).toBeInTheDocument()
    expect(mocks.closeTask).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))

    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'closed'))
    expect(mocks.closeTask).not.toHaveBeenCalled()
  })

  it('确认后只提交一次永久关闭，并提示已永久关闭', async () => {
    renderSettings({ isRecurring: true })

    fireEvent.click(screen.getByRole('button', { name: '永久关闭' }))
    const dialog = await screen.findByRole('dialog', { name: '永久关闭' })
    const confirm = within(dialog).getByRole('button', { name: '永久关闭' })
    fireEvent.click(confirm)
    fireEvent.click(confirm)

    await waitFor(() => expect(mocks.closeTask).toHaveBeenCalledTimes(1))
    expect(mocks.closeTask).toHaveBeenCalledWith(5, true)
    expect(mocks.toast.success).toHaveBeenCalledWith('已永久关闭')
  })

  it('提交失败保留弹层并可重试，提示原始错误', async () => {
    mocks.closeTask.mockRejectedValueOnce(new Error('关闭失败')).mockResolvedValueOnce(undefined)
    renderSettings({ isRecurring: true })

    fireEvent.click(screen.getByRole('button', { name: '永久关闭' }))
    const dialog = await screen.findByRole('dialog', { name: '永久关闭' })
    fireEvent.click(within(dialog).getByRole('button', { name: '永久关闭' }))

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('关闭失败'))
    expect(screen.getByRole('dialog', { name: '永久关闭' })).toBeInTheDocument()

    fireEvent.click(
      within(screen.getByRole('dialog', { name: '永久关闭' })).getByRole('button', {
        name: '永久关闭',
      }),
    )
    await waitFor(() => expect(mocks.closeTask).toHaveBeenCalledTimes(2))
  })

  it('非重复任务没有永久关闭入口', () => {
    renderSettings({ isRecurring: false })

    expect(screen.queryByRole('button', { name: '永久关闭' })).toBeNull()
  })
})

describe('TaskDetailSettings 来源行', () => {
  it('URL 来源渲染可点链接 + 复制按钮', () => {
    renderSettings({ externalSourceKey: 'https://github.com/o/r/pull/9#discussion_r1' })
    const link = screen.getByRole('link', {
      name: 'https://github.com/o/r/pull/9#discussion_r1',
    })
    expect(link).toHaveAttribute('href', 'https://github.com/o/r/pull/9#discussion_r1')
    expect(screen.getByLabelText('复制来源')).toBeInTheDocument()
  })

  it('桌面端 URL 来源右键弹应用内链接面板且不导航', () => {
    ;(globalThis as { isTauri?: boolean }).isTauri = true
    try {
      renderSettings({ externalSourceKey: 'https://github.com/o/r/pull/9#discussion_r1' })
      const link = screen.getByRole('link', {
        name: 'https://github.com/o/r/pull/9#discussion_r1',
      })

      fireEvent.contextMenu(link)

      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href: 'https://github.com/o/r/pull/9#discussion_r1',
        label: 'https://github.com/o/r/pull/9#discussion_r1',
        actions: ['copy-link', 'open-in-browser'],
      })
    } finally {
      delete (globalThis as { isTauri?: boolean }).isTauri
      useActionSheetStore.getState().close()
    }
  })

  it('非 URL 来源渲染等宽文本，不是链接', () => {
    renderSettings({ externalSourceKey: 'alert:checkout-eu-1#hash-abc' })
    expect(screen.getByText('alert:checkout-eu-1#hash-abc')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('没有来源时不渲染该行', () => {
    renderSettings()
    expect(screen.queryByText('来源')).toBeNull()
  })
})
