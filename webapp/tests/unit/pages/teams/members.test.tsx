import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamMembers } from '@/pages/teams/members'
import { useAgentStore } from '@/services/agent-store'
import { useServerFeaturesStore } from '@/services/server-features-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

const {
  getMock,
  addMemberMock,
  removeMemberMock,
  addAgentMock,
  removeAgentMock,
  giteaAccessMock,
  syncGiteaAccessMock,
} = vi.hoisted(() => ({
  getMock: vi.fn(),
  addMemberMock: vi.fn(),
  removeMemberMock: vi.fn(),
  addAgentMock: vi.fn(),
  removeAgentMock: vi.fn(),
  giteaAccessMock: vi.fn(),
  syncGiteaAccessMock: vi.fn(),
}))

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ user: { id: 1 } }),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    team: {
      get: getMock,
      addMember: addMemberMock,
      removeMember: removeMemberMock,
      addAgent: addAgentMock,
      removeAgent: removeAgentMock,
      giteaAccess: giteaAccessMock,
      syncGiteaAccess: syncGiteaAccessMock,
      list: vi.fn().mockResolvedValue({ items: [] }),
    },
    agent: {
      list: vi.fn().mockResolvedValue([]),
      listOverview: vi.fn().mockResolvedValue([]),
    },
  }),
}))

function team(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: '验收团队',
    description: '示例',
    ownerUserId: 1,
    repoCount: 0,
    openTaskCount: 0,
    taskCount: 0,
    memberCount: 2,
    owner: { userId: 1, displayName: '负责人', account: null, status: 'active' },
    members: [
      {
        userId: 3,
        displayName: '成员甲',
        account: 'a@example.test',
        status: 'active',
      },
    ],
    agents: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function renderMembers() {
  return render(
    <MemoryRouter initialEntries={['/teams/1/members']}>
      <Routes>
        <Route path="/teams/:id/members" element={<TeamMembers />} />
      </Routes>
    </MemoryRouter>,
  )
}

function renderSwitchableMembers() {
  function SwitchTeam() {
    const navigate = useNavigate()
    return (
      <button type="button" onClick={() => navigate('/teams/2/members')}>
        切换团队
      </button>
    )
  }
  return render(
    <MemoryRouter initialEntries={['/teams/1/members']}>
      <Routes>
        <Route
          path="/teams/:id/members"
          element={
            <>
              <SwitchTeam />
              <TeamMembers />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  )
}

describe('TeamMembers 治理入口', () => {
  beforeEach(() => {
    useServerFeaturesStore.setState({ giteaEnabled: true })
    vi.clearAllMocks()
    addMemberMock.mockResolvedValue({})
    removeMemberMock.mockResolvedValue({})
    giteaAccessMock.mockResolvedValue({
      state: 'no-builtin-repos',
      enabledCount: 0,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError: null,
      message: null,
    })
    syncGiteaAccessMock.mockResolvedValue({
      ok: true,
      teamCreated: false,
      membersAdded: 0,
      membersRemoved: 0,
      reposAttached: 0,
      staleReposRemoved: 0,
      pendingLogins: [],
      error: null,
    })
    useTeamStore.setState({ teams: [], loading: false, error: null })
    useUserStore.setState({ users: [], loading: false, error: null })
    useAgentStore.setState({ agents: [], overviews: [], loading: false, error: null })
  })

  it('成员行没有角色标签与角色切换', async () => {
    getMock.mockResolvedValue(team())
    renderMembers()

    await screen.findByText('成员甲')
    expect(screen.getByText('a@example.test')).toBeInTheDocument()
    expect(screen.queryByText('维护者')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '设为维护者 成员甲' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '设为成员 成员甲' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '移除成员 成员甲' })).toBeInTheDocument()
  })

  it('非 owner 看不到成员治理入口', async () => {
    getMock.mockResolvedValue(team({ ownerUserId: 2 }))
    renderMembers()

    await screen.findByText('成员甲')
    expect(screen.queryByText('维护者')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '移除成员 成员甲' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '添加成员' })).not.toBeInTheDocument()
  })

  it('成员页不再有删除团队入口', async () => {
    getMock.mockResolvedValue(team({ repoCount: 2, taskCount: 3 }))
    renderMembers()

    await screen.findByText('成员甲')
    expect(screen.queryByRole('button', { name: '删除团队' })).not.toBeInTheDocument()
    expect(screen.queryByText(/不能删除/)).not.toBeInTheDocument()
  })

  it('Gitea 正常时不显示同步状态', async () => {
    getMock.mockResolvedValue(team())
    giteaAccessMock.mockResolvedValue({
      state: 'enabled',
      enabledCount: 1,
      pendingLogins: [{ userId: 9, name: '成员乙' }],
      unsyncedCount: 0,
      syncError: null,
      message: null,
    })
    renderMembers()

    await screen.findByText('成员甲')
    await waitFor(() => expect(giteaAccessMock).toHaveBeenCalled())
    expect(screen.queryByText('Gitea 访问')).not.toBeInTheDocument()
    expect(screen.queryByText('已开通')).not.toBeInTheDocument()
  })

  it('Gitea 读取 pending 时成员操作仍可执行', async () => {
    getMock.mockResolvedValue(team())
    giteaAccessMock.mockImplementation(() => new Promise(() => {}))
    renderMembers()

    const button = await screen.findByRole('button', { name: '移除成员 成员甲' })
    fireEvent.click(button)
    await waitFor(() => expect(getMock.mock.calls.length).toBeGreaterThanOrEqual(2))
    await new Promise((resolve) => setTimeout(resolve, 0))

    // Gitea 读仍 pending；第二次操作不能被 pending 吞掉。
    fireEvent.click(button)
    await waitFor(() => expect(removeMemberMock).toHaveBeenCalledTimes(2))
  })

  it('Gitea 刷新失败时即使已有旧状态也显示错误', async () => {
    getMock.mockResolvedValue(team())
    giteaAccessMock
      .mockResolvedValueOnce({
        state: 'enabled',
        enabledCount: 1,
        pendingLogins: [],
        unsyncedCount: 0,
        syncError: null,
        message: null,
      })
      .mockRejectedValue(new Error('刷新失败'))
    renderMembers()

    await screen.findByText('成员甲')
    await waitFor(() => expect(giteaAccessMock).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: '移除成员 成员甲' }))
    expect(await screen.findByText('刷新失败')).toBeInTheDocument()
  })

  it('Gitea 同步失败对所有成员可见，重试仅负责人', async () => {
    getMock.mockResolvedValue(team({ ownerUserId: 2 }))
    giteaAccessMock.mockResolvedValue({
      state: 'enabled',
      enabledCount: 1,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError: '连接 Gitea 失败，请检查地址与网络后重试。',
      message: null,
    })
    const first = renderMembers()
    expect(await screen.findByText('连接 Gitea 失败，请检查地址与网络后重试。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument()
    first.unmount()

    getMock.mockResolvedValue(team())
    renderMembers()
    expect(await screen.findByText('连接 Gitea 失败，请检查地址与网络后重试。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(syncGiteaAccessMock).toHaveBeenCalledWith({ teamId: 1 }))
  })

  it('Gitea 未开通、未配置、不可达时显示服务端原因', async () => {
    getMock.mockResolvedValue(team())
    giteaAccessMock.mockResolvedValueOnce({
      state: 'not-enabled',
      enabledCount: 0,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError: null,
      message: 'Gitea 访问尚未开通。',
    })
    const first = renderMembers()
    expect(await screen.findByText('Gitea 访问尚未开通。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    first.unmount()

    giteaAccessMock.mockResolvedValueOnce({
      state: 'not-configured',
      enabledCount: 0,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError: null,
      message: '内置 Gitea 还没有配置完成，请联系管理员。',
    })
    const second = renderMembers()
    expect(await screen.findByText('内置 Gitea 还没有配置完成，请联系管理员。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument()
    second.unmount()

    giteaAccessMock.mockResolvedValueOnce({
      state: 'unavailable',
      enabledCount: 0,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError: null,
      message: '连接 Gitea 失败，请检查地址与网络后重试。其他内容不受影响。',
    })
    renderMembers()
    expect(
      await screen.findByText('连接 Gitea 失败，请检查地址与网络后重试。其他内容不受影响。'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })

  it('Gitea 读并发时旧响应不覆盖新状态', async () => {
    getMock.mockResolvedValue(team())
    let resolveFirst: (value: Record<string, unknown>) => void = () => {}
    const first = new Promise<Record<string, unknown>>((resolve) => {
      resolveFirst = resolve
    })
    giteaAccessMock.mockReturnValueOnce(first).mockResolvedValueOnce({
      state: 'enabled',
      enabledCount: 2,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError: '新失败',
      message: null,
    })
    renderMembers()

    fireEvent.click(await screen.findByRole('button', { name: '移除成员 成员甲' }))
    await waitFor(() => expect(giteaAccessMock.mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(await screen.findByText('新失败')).toBeInTheDocument()

    resolveFirst({
      state: 'enabled',
      enabledCount: 1,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError: '旧失败',
      message: null,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(screen.getByText('新失败')).toBeInTheDocument()
  })

  it('成员治理后立即刷新 Gitea 段', async () => {
    getMock.mockResolvedValue(team())
    giteaAccessMock
      .mockResolvedValueOnce({
        state: 'enabled',
        enabledCount: 1,
        pendingLogins: [],
        unsyncedCount: 0,
        syncError: '第一次失败',
        message: null,
      })
      .mockResolvedValueOnce({
        state: 'enabled',
        enabledCount: 2,
        pendingLogins: [],
        unsyncedCount: 0,
        syncError: '第二次失败',
        message: null,
      })
    renderMembers()

    await screen.findByText('第一次失败')
    fireEvent.click(await screen.findByRole('button', { name: '移除成员 成员甲' }))
    await waitFor(() => expect(giteaAccessMock.mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(await screen.findByText('第二次失败')).toBeInTheDocument()
  })

  it('Gitea 关闭时不显示入口，也不请求 Gitea 状态', async () => {
    useServerFeaturesStore.setState({ giteaEnabled: false })
    getMock.mockResolvedValue(team())
    renderMembers()

    await screen.findByText('成员甲')
    expect(screen.queryByText('Gitea 访问')).toBeNull()
    expect(giteaAccessMock).not.toHaveBeenCalled()
  })

  it('切换团队时重新读取新团队的 Gitea 状态', async () => {
    getMock.mockResolvedValue(team())
    giteaAccessMock.mockResolvedValue({
      state: 'enabled',
      enabledCount: 0,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError: null,
      message: null,
    })
    renderSwitchableMembers()

    await screen.findByText('成员甲')
    await waitFor(() => expect(giteaAccessMock).toHaveBeenCalled())
    giteaAccessMock.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '切换团队' }))

    await waitFor(() =>
      expect(giteaAccessMock.mock.calls.some(([arg]) => arg.teamId === 2)).toBe(true),
    )
  })
})
