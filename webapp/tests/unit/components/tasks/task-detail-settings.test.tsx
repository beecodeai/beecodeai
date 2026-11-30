import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
vi.mock('@/components/repo-picker.js', () => ({
  RepoPicker: ({ visible, onSelect }: { visible: boolean; onSelect: (id: number) => void }) =>
    visible ? (
      <div>
        <button type="button" onClick={() => onSelect(2)}>
          选择库二
        </button>
        <button type="button" onClick={() => onSelect(3)}>
          选择库三
        </button>
      </div>
    ) : null,
}))
vi.mock('@/components/tasks/set-parent-picker.js', () => ({ SetParentPicker: () => null }))
vi.mock('@/components/tasks/task-owner-sheet.js', () => ({
  TaskOwnerSheet: () => null,
  selectOwnerCandidates: () => [],
}))
vi.mock('@/components/tasks/recurring-settings.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/tasks/recurring-settings.js')>()
  return { ...original, RecurringSettings: () => <div data-testid="recurring" /> }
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

  it('待办：换库随卡内保存提交 repoId', async () => {
    renderSettings()

    fireEvent.click(screen.getByText('代码库').closest('button')!)
    fireEvent.click(screen.getByRole('button', { name: '选择库二' }))
    expect(screen.getByText('库二', { exact: true })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledTimes(1))
    expect(mocks.updateTask).toHaveBeenCalledWith(
      5,
      expect.objectContaining({ repoId: 2, title: '任务标题' }),
    )
  })

  it('待办：换团队只改表单，不发请求、不弹提示；代码库未选择且保存禁用', () => {
    renderSettings(
      {},
      {
        teams: [...TEAMS, { id: 2, name: '团队二' } as unknown as TeamConfig],
        repos: [...REPOS, { id: 3, name: '库三', teamId: 2 } as unknown as RepoConfig],
      },
    )

    fireEvent.click(screen.getByText('团队').closest('button')!)
    fireEvent.click(screen.getByText('团队二').closest('button')!)

    expect(
      screen
        .getAllByRole('button')
        .find(
          (button) =>
            button.textContent?.includes('团队') && button.textContent?.includes('团队二'),
        ),
    ).toBeInTheDocument()
    expect(screen.getByText('未选择', { exact: true })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    expect(mocks.updateTask).not.toHaveBeenCalled()
    expect(mocks.toast.info).not.toHaveBeenCalledWith('已切换团队，请重新选择代码库')
  })

  it('待办：换团队后选库保存，只发一次请求且同时带团队和库', async () => {
    renderSettings(
      {},
      {
        teams: [...TEAMS, { id: 2, name: '团队二' } as unknown as TeamConfig],
        repos: [...REPOS, { id: 3, name: '库三', teamId: 2 } as unknown as RepoConfig],
      },
    )

    fireEvent.click(screen.getByText('团队').closest('button')!)
    fireEvent.click(screen.getByText('团队二').closest('button')!)
    fireEvent.click(screen.getByText('代码库').closest('button')!)
    fireEvent.click(screen.getByRole('button', { name: '选择库三' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledTimes(1))
    expect(mocks.updateTask).toHaveBeenCalledWith(
      5,
      expect.objectContaining({ teamId: 2, repoId: 3 }),
    )
  })

  it('0 库团队加载中显示加载态，不提前显示空态', () => {
    renderSettings({ teamId: 2, repoId: null }, { reposLoading: true })
    expect(screen.getByText('加载中…')).toBeInTheDocument()
    expect(screen.queryByText(/该团队没有可用的代码库/)).not.toBeInTheDocument()
  })

  it('0 库团队加载完成显示说明文字并禁用保存', () => {
    renderSettings({ teamId: 2, repoId: null }, { reposLoading: false })
    expect(screen.getByText(/该团队没有可用的代码库/)).toBeInTheDocument()
    expect(screen.queryByText('代码库', { exact: true })?.closest('button')).toBeNull()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
  })

  it('任务所在库已归档：库照常显示、保存可用，不按“没有可用库”处理', async () => {
    renderSettings(
      {},
      { repos: [{ id: 1, name: '库一', teamId: 1, archivedAt: 10 } as unknown as RepoConfig] },
    )

    expect(screen.queryByText(/该团队没有可用的代码库/)).not.toBeInTheDocument()
    expect(screen.getByText('库一', { exact: true })).toBeInTheDocument()
    const save = screen.getByRole('button', { name: '保存' })
    expect(save).toBeEnabled()
    fireEvent.click(save)
    await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledTimes(1))
    // 库没变就不带 repoId；关键是保存没被“没有可用库”卡住
    expect(mocks.updateTask).toHaveBeenCalledWith(5, expect.objectContaining({ title: '任务标题' }))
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
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledTimes(1))
    expect(mocks.updateTask).not.toHaveBeenCalledWith(
      5,
      expect.objectContaining({ credentialIds: expect.anything() }),
    )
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

    const description = screen.getByText('任务描述')
    expect(description).toHaveClass('max-h-[40vh]')
    expect(description).toHaveClass('overflow-y-auto')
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
    expect(screen.getByText('重复任务配置')).toBeInTheDocument()
    unmount()

    renderSettings({ agentIds: [1], isRecurring: false })
    expect(screen.queryByText('重复任务配置')).toBeNull()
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
