/**
 * RepoForm 清空 / 首尾空白归一保存测试
 *
 * 覆盖提案 v4 §五：
 * 1) 编辑清空描述+分支 → 提交 null，按钮收敛，字段回填为空/main；
 * 2) 编辑纯空白 → 同样落 null；
 * 3) 编辑非空带首尾空白分支 → trim 后提交；
 * 4) 创建纯空白描述+分支 → 提交 undefined（后端落 NULL / 默认 main）；
 * 5) 编辑未改动 → 保存禁用。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk'
import { RepoForm } from '@/pages/repos/form'
import { useRepoStore } from '@/services/repo-store'
import { useServerFeaturesStore } from '@/services/server-features-store'
import { useTeamStore } from '@/services/team-store'

const { getMock, updateMock, createMock, provisionMock, listCompMock, pushMirrorGetMock } =
  vi.hoisted(() => ({
    getMock: vi.fn(),
    updateMock: vi.fn(),
    createMock: vi.fn(),
    provisionMock: vi.fn(),
    listCompMock: vi.fn(),
    pushMirrorGetMock: vi.fn(),
  }))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    repo: {
      get: getMock,
      update: updateMock,
      create: createMock,
      provision: provisionMock,
      list: vi.fn(),
      pushMirrorGet: pushMirrorGetMock,
    },
    credential: { list: vi.fn().mockResolvedValue([]) },
    computer: { list: listCompMock },
    team: { list: vi.fn().mockResolvedValue({ items: [] }), get: vi.fn() },
  }),
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () => ({ user: { id: 1, isSuperAdmin: false } }),
}))

function gitRepo(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    teamId: 1,
    teamName: '验收团队',
    name: 'Repo 1',
    repoType: 'git',
    computerId: null,
    gitUrl: 'https://github.com/example/repo.git',
    branch: 'develop',
    description: '旧描述',
    subdirectory: null,
    localPath: null,
    allowInitScript: false,
    initSh: null,
    workdirCacheJson: null,
    initSource: 'repo_file',
    workdirCacheSource: 'repo_file',
    pinnedAt: null,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    ...overrides,
  }
}

function renderForm(path: string, routePath: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={routePath} element={<RepoForm />} />
      </Routes>
    </MemoryRouter>,
  )
}

function setTeamOwner(ownerUserId: number) {
  useTeamStore.setState((state) => ({
    teams: state.teams.map((team) => ({ ...team, ownerUserId })),
  }))
}

const desc = () => screen.getByPlaceholderText('代码库描述（可选）')
const branch = () => screen.getByPlaceholderText('main')
const save = () => screen.getByRole('button', { name: '保存' })

beforeEach(() => {
  // 默认按已配置 Gitea 的部署跑既有用例；未配置场景在用例内单独置为 false。
  useServerFeaturesStore.setState({ giteaEnabled: true })
})

describe('RepoForm 清空与空白归一', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listCompMock.mockResolvedValue([])
    useRepoStore.setState({ repos: [], loading: false, error: null })
    useTeamStore.setState({
      teams: [
        {
          id: 1,
          name: '验收团队',
          description: null,
          ownerUserId: 1,
          repoCount: 0,
          openTaskCount: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      activeTeamId: 1,
      loading: false,
      error: null,
    })
  })

  it('创建页暴露 4 个类型按钮（含内置 Gitea）', () => {
    renderForm('/repos/create', '/repos/create')
    expect(screen.getByRole('button', { name: 'Git 仓库' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '本地路径' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '临时目录' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '内置 Gitea' })).toBeInTheDocument()
  })

  it('未配置 Gitea 时创建页只有 3 个类型，没有内置 Gitea', () => {
    useServerFeaturesStore.setState({ giteaEnabled: false })
    renderForm('/repos/create', '/repos/create')

    expect(screen.getByRole('button', { name: 'Git 仓库' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '本地路径' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '临时目录' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '内置 Gitea' })).not.toBeInTheDocument()
  })

  it('内置 Gitea 创建：地址自动生成，不提交 gitUrl / branch', async () => {
    createMock.mockResolvedValue(
      gitRepo({
        id: 9,
        repoType: 'builtin_gitea',
        gitUrl: null,
        giteaRepoName: null,
        giteaSyncError: null,
        giteaPendingUserIds: [],
      }),
    )
    renderForm('/repos/create', '/repos/create')
    fireEvent.click(screen.getByRole('button', { name: '内置 Gitea' }))
    expect(screen.getByText('创建后自动生成')).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText('例如：官方网站'), {
      target: { value: '官网' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建', exact: true }))
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    const params = createMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.repoType).toBe('builtin_gitea')
    expect(params.gitUrl).toBeUndefined()
    expect(params.branch).toBeUndefined()
  })

  it('内置 Gitea 创建失败：展示原因并可重试；普通成员看不到删除', async () => {
    setTeamOwner(2)
    const failedRepo = gitRepo({
      id: 11,
      repoType: 'builtin_gitea',
      gitUrl: null,
      giteaRepoName: null,
      giteaSyncError: '连接 Gitea 失败，请检查 Gitea 地址与网络后重试。',
    })
    getMock.mockResolvedValue(failedRepo)
    provisionMock.mockResolvedValue({
      ...failedRepo,
      gitUrl: 'http://gitea.test/beecodeai/guan-wang-11.git',
      giteaRepoName: 'guan-wang-11',
      giteaSyncError: null,
      giteaErrorCode: null,
      giteaPendingUserIds: [],
    })
    renderForm('/repos/11', '/repos/:id')
    await screen.findByText('创建未完成')
    expect(screen.getByText('连接 Gitea 失败，请检查 Gitea 地址与网络后重试。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除代码库' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() =>
      expect(provisionMock).toHaveBeenCalledWith({ id: 11, recreateMissing: false }),
    )
  })

  it('内置 Gitea 创建中：删除按钮只在页面底部出现一次', async () => {
    getMock.mockResolvedValue(
      gitRepo({
        id: 15,
        repoType: 'builtin_gitea',
        gitUrl: null,
        giteaRepoName: null,
        giteaSyncError: null,
      }),
    )
    renderForm('/repos/15', '/repos/:id')
    await screen.findByText('创建中')
    expect(screen.getByText('危险操作')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '删除代码库' })).toHaveLength(1)
  })

  it('内置 Gitea 归档只读：地址单行可滚动并可复制', async () => {
    getMock.mockResolvedValue(
      gitRepo({
        id: 13,
        repoType: 'builtin_gitea',
        gitUrl: 'http://gitea.test/beecodeai/guan-wang-13.git',
        giteaRepoName: 'guan-wang-13',
        giteaSyncError: null,
        archivedAt: 1,
      }),
    )
    renderForm('/repos/13', '/repos/:id')
    const address = await screen.findByText('http://gitea.test/beecodeai/guan-wang-13.git')
    expect(address.className).toContain('text-scroll')
    expect(screen.getByRole('button', { name: '复制地址' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '恢复代码库' })).toBeInTheDocument()
  })

  it('内置 Gitea 正常态：编辑页地址折行完整，复制在标题行右侧', async () => {
    getMock.mockResolvedValue(
      gitRepo({
        id: 12,
        repoType: 'builtin_gitea',
        gitUrl: 'http://gitea.test/beecodeai/guan-wang-12.git',
        giteaRepoName: 'guan-wang-12',
        giteaSyncError: null,
      }),
    )
    renderForm('/repos/12', '/repos/:id')
    const address = await screen.findByText('http://gitea.test/beecodeai/guan-wang-12.git')
    expect(address.className).toContain('break-all')
    expect(screen.getByRole('button', { name: '复制' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '同步 Gitea 成员' })).not.toBeInTheDocument()
    expect(
      screen.queryByText('由系统生成，不可修改。首次使用前需要先在 Gitea 登录一次。'),
    ).not.toBeInTheDocument()
  })

  it('编辑清空描述与分支：提交 null，按钮收敛，回填为空与 main', async () => {
    getMock.mockResolvedValue(gitRepo())
    updateMock.mockResolvedValue(gitRepo({ branch: 'main', description: null }))

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')

    fireEvent.change(desc(), { target: { value: '' } })
    fireEvent.change(branch(), { target: { value: '' } })
    await waitFor(() => expect(save()).toBeEnabled())
    fireEvent.click(save())

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    const params = updateMock.mock.calls[0][0] as Record<string, unknown>
    expect(params).toMatchObject({ id: 1, branch: null, description: null })
    await waitFor(() => expect(save()).toBeDisabled())
    expect(desc()).toHaveValue('')
    expect(branch()).toHaveValue('main')
  })

  it('编辑描述与分支仅输入空白：提交 null', async () => {
    getMock.mockResolvedValue(gitRepo())
    updateMock.mockResolvedValue(gitRepo({ branch: 'main', description: null }))

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')

    fireEvent.change(desc(), { target: { value: '   ' } })
    fireEvent.change(branch(), { target: { value: '  ' } })
    await waitFor(() => expect(save()).toBeEnabled())
    fireEvent.click(save())

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    const params = updateMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.description).toBeNull()
    expect(params.branch).toBeNull()
  })

  it('编辑非空带首尾空白的分支：trim 后提交', async () => {
    getMock.mockResolvedValue(gitRepo())
    updateMock.mockResolvedValue(gitRepo({ branch: 'develop' }))

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')

    fireEvent.change(branch(), { target: { value: '  develop  ' } })
    await waitFor(() => expect(save()).toBeEnabled())
    fireEvent.click(save())

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect((updateMock.mock.calls[0][0] as Record<string, unknown>).branch).toBe('develop')
  })

  it('创建纯空白描述与分支：提交 undefined（后端落 NULL / 默认 main）', async () => {
    createMock.mockResolvedValue(gitRepo({ id: 2 }))

    renderForm('/repos/create', '/repos/create')

    fireEvent.change(screen.getByPlaceholderText('例如：官方网站'), {
      target: { value: 'New Repo' },
    })
    fireEvent.change(screen.getByPlaceholderText('https://github.com/user/repo.git'), {
      target: { value: 'https://github.com/example/new.git' },
    })
    fireEvent.change(desc(), { target: { value: '   ' } })
    fireEvent.change(branch(), { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: '创建', exact: true }))

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    const params = createMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.description).toBeUndefined()
    expect(params.teamId).toBe(1)
    expect(params.branch).toBeUndefined()
  })

  it('同名只按当前团队判重：其他团队同名不阻塞创建', async () => {
    useRepoStore.setState({
      repos: [
        gitRepo({ id: 2, teamId: 2, name: 'New Repo' }),
        gitRepo({ id: 3, teamId: 1, name: 'Other Repo' }),
      ],
      loading: false,
      error: null,
    })
    createMock.mockResolvedValue(gitRepo({ id: 4 }))

    renderForm('/repos/create', '/repos/create')
    fireEvent.change(screen.getByPlaceholderText('例如：官方网站'), {
      target: { value: 'New Repo' },
    })
    fireEvent.change(screen.getByPlaceholderText('https://github.com/user/repo.git'), {
      target: { value: 'https://github.com/example/new.git' },
    })

    await waitFor(() =>
      expect(screen.getByRole('button', { name: '创建', exact: true })).toBeEnabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: '创建', exact: true }))
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({ teamId: 1, name: 'New Repo' })
  })

  it('编辑自己且不改名：不把自己判成重名，可保存', async () => {
    useRepoStore.setState({ repos: [gitRepo()], loading: false, error: null })
    getMock.mockResolvedValue(gitRepo())
    updateMock.mockResolvedValue(gitRepo({ description: '新描述' }))

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')
    expect(save()).toBeDisabled()
    fireEvent.change(desc(), { target: { value: '新描述' } })
    await waitFor(() => expect(save()).toBeEnabled())
    fireEvent.click(save())
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect(updateMock.mock.calls[0]?.[0]).toMatchObject({ id: 1, name: 'Repo 1' })
  })

  it('编辑未改动：保存禁用', async () => {
    getMock.mockResolvedValue(gitRepo())

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')
    expect(save()).toBeDisabled()
  })
})

describe('RepoForm Git 双 Tab 保存边界', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listCompMock.mockResolvedValue([])
    useRepoStore.setState({ repos: [], loading: false, error: null })
  })

  const saveButton = () => screen.getByRole('button', { name: '保存' })
  const saveButtons = () => screen.getAllByRole('button', { name: '保存' })
  const basicTab = () => screen.getByRole('tab', { name: '基本信息' })
  const workspaceTab = () => screen.getByRole('tab', { name: '工作区' })

  async function openGitRepo() {
    getMock.mockResolvedValue(gitRepo())
    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')
  }

  function wireBody(call: unknown) {
    return JSON.parse(JSON.stringify(call))
  }

  it('基本信息保存只提交本卡字段', async () => {
    updateMock.mockResolvedValue(gitRepo({ description: '新描述' }))
    await openGitRepo()

    fireEvent.change(desc(), { target: { value: '新描述' } })
    await waitFor(() => expect(saveButton()).toBeEnabled())
    fireEvent.click(saveButton())

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect(wireBody(updateMock.mock.calls[0][0])).toEqual({
      id: 1,
      name: 'Repo 1',
      gitUrl: 'https://github.com/example/repo.git',
      branch: 'develop',
      description: '新描述',
    })
  })

  it('工作区保存只提交本卡字段', async () => {
    updateMock.mockResolvedValue(
      gitRepo({
        subdirectory: 'packages/app',
        allowInitScript: true,
        initSh: 'npm ci',
        workdirCacheJson: '{"version":1,"entries":[]}',
      }),
    )
    await openGitRepo()

    fireEvent.click(workspaceTab())
    fireEvent.change(screen.getByPlaceholderText('留空表示仓库根目录'), {
      target: { value: 'packages/app' },
    })
    fireEvent.click(screen.getByRole('switch'))
    fireEvent.click(screen.getAllByRole('radio', { name: '使用代码库配置' })[0])
    fireEvent.change(screen.getByPlaceholderText('.beecodeai/init.sh 内容'), {
      target: { value: 'npm ci' },
    })
    fireEvent.click(screen.getAllByRole('radio', { name: '使用代码库配置' })[1])
    fireEvent.change(screen.getByPlaceholderText('.beecodeai/workdir-cache.json 内容'), {
      target: { value: '{"version":1,"entries":[]}' },
    })

    await waitFor(() => expect(saveButton()).toBeEnabled())
    fireEvent.click(saveButton())

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect(wireBody(updateMock.mock.calls[0][0])).toEqual({
      id: 1,
      subdirectory: 'packages/app',
      allowInitScript: true,
      initSh: 'npm ci',
      workdirCacheJson: '{"version":1,"entries":[]}',
    })
  })

  it('工作区未保存的编辑在基本信息保存后不丢', async () => {
    updateMock.mockResolvedValue(gitRepo({ description: '新描述' }))
    await openGitRepo()

    fireEvent.click(workspaceTab())
    fireEvent.change(screen.getByPlaceholderText('留空表示仓库根目录'), {
      target: { value: 'packages/app' },
    })
    fireEvent.click(basicTab())
    fireEvent.change(desc(), { target: { value: '新描述' } })
    await waitFor(() => expect(saveButton()).toBeEnabled())
    fireEvent.click(saveButton())
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))

    fireEvent.click(workspaceTab())
    expect(screen.getByPlaceholderText('留空表示仓库根目录')).toHaveValue('packages/app')
    expect(saveButton()).toBeEnabled()
  })

  it('同一时刻只有一个保存按钮', async () => {
    await openGitRepo()
    expect(saveButtons()).toHaveLength(1)
    fireEvent.click(workspaceTab())
    expect(saveButtons()).toHaveLength(1)
  })

  it('本地路径与临时目录不渲染 Tab 栏', async () => {
    getMock.mockResolvedValue(
      gitRepo({ repoType: 'local_path', gitUrl: null, computerId: 1, localPath: '/tmp/x' }),
    )
    const local = renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('/tmp/x')
    expect(screen.queryAllByRole('tab')).toHaveLength(0)
    local.unmount()

    getMock.mockResolvedValue(
      gitRepo({ repoType: 'local_path', gitUrl: null, computerId: 1, localPath: '/tmp/y' }),
    )
    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')
    expect(screen.queryAllByRole('tab')).toHaveLength(0)
  })
})
describe('RepoForm 改归属团队', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listCompMock.mockResolvedValue([])
    useRepoStore.setState({ repos: [], loading: false, error: null })
    useTeamStore.setState({
      teams: [
        {
          id: 1,
          name: '验收团队',
          description: null,
          ownerUserId: 1,
          repoCount: 1,
          openTaskCount: 0,
          createdAt: 0,
          updatedAt: 0,
        },
        {
          id: 2,
          name: '目标团队',
          description: null,
          ownerUserId: 1,
          repoCount: 0,
          openTaskCount: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      activeTeamId: 1,
      loading: false,
      error: null,
    })
  })

  it('改归属先确认，确认后提交 teamId 并提示迁移计数', async () => {
    getMock.mockResolvedValue(gitRepo())
    updateMock.mockResolvedValue({
      ...gitRepo({ teamId: 2, teamName: '目标团队' }),
      movedTaskCount: 5,
      activeSessionCount: 2,
      detachedAgentCount: 1,
    })

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')
    fireEvent.click(screen.getByRole('button', { name: '更换' }))
    expect(screen.getByText('更换归属团队')).toBeInTheDocument()
    const target = await screen.findAllByRole('button', { name: '目标团队' })
    fireEvent.click(target[target.length - 1]!)

    expect(screen.getAllByText('更换归属团队').length).toBeGreaterThan(0)
    expect(updateMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '确认更换' }))
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect((updateMock.mock.calls[0][0] as Record<string, unknown>).teamId).toBe(2)
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        '已迁移到「目标团队」，含 5 个任务；2 个运行中对话；1 位成员的智能体不在新团队',
      ),
    )
  })

  it('负责人不在目标团队时展示拒绝弹层与任务负责人', async () => {
    getMock.mockResolvedValue(gitRepo())
    const error = new SdkError('有开放任务的负责人不在目标团队', 409, 'TaskOwnerNotInTeam', {
      teamId: 2,
      total: 1,
      tasks: [{ id: 9, title: '迁移前任务', ownerUserId: 7, ownerDisplayName: '外部负责人' }],
    })
    updateMock.mockRejectedValue(error)

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')
    fireEvent.click(screen.getByRole('button', { name: '更换' }))
    expect(screen.getByText('更换归属团队')).toBeInTheDocument()
    const target = await screen.findAllByRole('button', { name: '目标团队' })
    fireEvent.click(target[target.length - 1]!)
    fireEvent.click(screen.getByRole('button', { name: '确认更换' }))

    expect(await screen.findByText('无法更换归属团队')).toBeInTheDocument()
    expect(screen.getByText('迁移前任务')).toBeInTheDocument()
    expect(screen.getByText('外部负责人')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '去团队成员页' })).toBeInTheDocument()
  })

  it('团队成员可编辑普通字段，但没有更换归属和删除', async () => {
    setTeamOwner(2)
    getMock.mockResolvedValue(gitRepo())
    updateMock.mockResolvedValue(gitRepo({ description: '成员改' }))

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')
    expect(screen.queryByRole('button', { name: '更换' })).toBeNull()
    expect(screen.queryByRole('button', { name: '删除代码库' })).toBeNull()

    fireEvent.change(desc(), { target: { value: '成员改' } })
    await waitFor(() => expect(save()).toBeEnabled())
    fireEvent.click(save())
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect((updateMock.mock.calls[0][0] as Record<string, unknown>).teamId).toBeUndefined()
  })

  it('未改归属时保存不提交 teamId', async () => {
    getMock.mockResolvedValue(gitRepo())
    updateMock.mockResolvedValue(gitRepo({ description: '新描述' }))

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')
    fireEvent.change(desc(), { target: { value: '新描述' } })
    await waitFor(() => expect(save()).toBeEnabled())
    fireEvent.click(save())

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1))
    expect((updateMock.mock.calls[0][0] as Record<string, unknown>).teamId).toBeUndefined()
  })
})

describe('RepoForm 创建页归属团队', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listCompMock.mockResolvedValue([])
    useRepoStore.setState({ repos: [], loading: false, error: null })
    useTeamStore.setState({
      teams: [
        {
          id: 1,
          name: '验收团队',
          description: null,
          ownerUserId: 1,
          repoCount: 0,
          openTaskCount: 0,
          createdAt: 0,
          updatedAt: 0,
        },
        {
          id: 2,
          name: '目标团队',
          description: null,
          ownerUserId: 1,
          repoCount: 0,
          openTaskCount: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      activeTeamId: 1,
      loading: false,
      error: null,
    })
  })

  it('创建页点归属团队打开选择器，切换后按所选团队创建', async () => {
    createMock.mockResolvedValue(gitRepo({ id: 2, teamId: 2, teamName: '目标团队' }))
    renderForm('/repos/create', '/repos/create')

    // 回归：创建页只渲染按钮、不渲染弹层时，这里取不到 dialog，点击也没反应。
    expect(screen.getByRole('dialog', { name: '选择归属团队' })).toHaveClass('invisible')
    fireEvent.click(screen.getAllByRole('button', { name: /验收团队/ })[0]!)
    expect(screen.getByRole('dialog', { name: '选择归属团队' })).not.toHaveClass('invisible')

    fireEvent.click(screen.getByRole('button', { name: '目标团队' }))
    fireEvent.change(screen.getByPlaceholderText('例如：官方网站'), { target: { value: '新库' } })
    fireEvent.change(screen.getByPlaceholderText('https://github.com/user/repo.git'), {
      target: { value: 'https://github.com/example/new.git' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建', exact: true }))

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock.mock.calls[0]?.[0]).toMatchObject({ teamId: 2, name: '新库' })
  })
})

describe('RepoForm 创建页不配置工作区', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listCompMock.mockResolvedValue([])
    useRepoStore.setState({ repos: [], loading: false, error: null })
    useTeamStore.setState({
      teams: [
        {
          id: 1,
          name: '验收团队',
          description: null,
          ownerUserId: 1,
          repoCount: 0,
          openTaskCount: 0,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      activeTeamId: 1,
      loading: false,
      error: null,
    })
  })

  function expectNoWorkspaceFields() {
    expect(screen.queryByText('工作子目录')).not.toBeInTheDocument()
    expect(screen.queryByText('初始化脚本')).not.toBeInTheDocument()
    expect(screen.queryByText('init.sh 来源')).not.toBeInTheDocument()
    expect(screen.queryByText('工作目录缓存来源')).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText('留空表示仓库根目录')).not.toBeInTheDocument()
  }

  it('Git 创建页不出现工作区四项，创建请求不带工作区字段', async () => {
    createMock.mockResolvedValue(gitRepo({ id: 2 }))
    renderForm('/repos/create', '/repos/create')
    expectNoWorkspaceFields()

    fireEvent.change(screen.getByPlaceholderText('例如：官方网站'), {
      target: { value: 'New Repo' },
    })
    fireEvent.change(screen.getByPlaceholderText('https://github.com/user/repo.git'), {
      target: { value: 'https://github.com/example/new.git' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建', exact: true }))

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1))
    expect(createMock.mock.calls[0]?.[0]).toEqual({
      teamId: 1,
      name: 'New Repo',
      repoType: 'git',
      gitUrl: 'https://github.com/example/new.git',
      branch: 'main',
    })
  })

  it('内置 Gitea 创建页不出现工作区四项，也不再提示去详情查看/修改', () => {
    renderForm('/repos/create', '/repos/create')
    fireEvent.click(screen.getByRole('button', { name: '内置 Gitea' }))

    expectNoWorkspaceFields()
    expect(screen.getByText('创建后自动生成')).toBeInTheDocument()
    expect(screen.getByText('自动')).toBeInTheDocument()
    expect(screen.queryByText('可在详情查看。')).not.toBeInTheDocument()
    expect(screen.queryByText('创建后在详情里修改。')).not.toBeInTheDocument()
  })
})

describe('RepoForm 代码同步页签', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listCompMock.mockResolvedValue([])
    useRepoStore.setState({ repos: [], loading: false, error: null })
    useTeamStore.setState({
      teams: [
        {
          id: 1,
          name: '验收团队',
          description: null,
          ownerUserId: 1,
          repoCount: 1,
          openTaskCount: 0,
          canGovern: true,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      activeTeamId: 1,
      loading: false,
      error: null,
    })
  })

  function builtinRepo() {
    return gitRepo({
      repoType: 'builtin_gitea',
      gitUrl: 'http://gitea.test/beecodeai/repo-1.git',
      giteaRepoName: 'repo-1',
    })
  }

  function mirrorView(count: number) {
    return {
      repoMissing: false,
      archived: false,
      syncing: false,
      syncPending: false,
      mirrors: Array.from({ length: count }, (_, index) => ({
        remoteName: 'remote-' + index,
        url: 'https://github.com/acme/backup-' + index + '.git',
        intervalSeconds: 7200,
        syncOnCommit: true,
        status: 'ok',
        lastAttemptAt: Date.now(),
        error: null,
      })),
    }
  }

  it('内置 Gitea 才显示代码同步页签，点击后加载目标列表', async () => {
    getMock.mockResolvedValue(builtinRepo())
    pushMirrorGetMock.mockResolvedValue(mirrorView(1))

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')

    expect(screen.getByRole('tab', { name: '基本信息' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '工作区' })).toBeInTheDocument()
    const syncTab = screen.getByRole('tab', { name: '代码同步' })
    fireEvent.click(syncTab)

    expect(await screen.findByText('1 个同步目标')).toBeInTheDocument()
    expect(pushMirrorGetMock).toHaveBeenCalledWith({ repoId: 1 })
    expect(screen.getByText('https://github.com/acme/backup-0.git')).toBeInTheDocument()
  })

  it('普通 Git 代码库没有代码同步页签', async () => {
    getMock.mockResolvedValue(gitRepo())

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')

    expect(screen.queryByRole('tab', { name: '代码同步' })).not.toBeInTheDocument()
    expect(pushMirrorGetMock).not.toHaveBeenCalled()
  })

  it('删除代码库提示将停止全部同步目标', async () => {
    getMock.mockResolvedValue(builtinRepo())
    pushMirrorGetMock.mockResolvedValue(mirrorView(2))

    renderForm('/repos/1', '/repos/:id')
    await screen.findByDisplayValue('旧描述')
    fireEvent.click(screen.getByRole('button', { name: '删除代码库' }))

    await waitFor(() => expect(pushMirrorGetMock).toHaveBeenCalledWith({ repoId: 1 }))
    expect(await screen.findByText(/全部 2 个同步目标/)).toBeInTheDocument()
    expect(screen.getByText(/旧令牌不会自动清除/)).toBeInTheDocument()
  })
})
