import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamMembers } from '@/pages/teams/members'
import { useAgentStore } from '@/services/agent-store'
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
    canGovern: true,
    owner: { userId: 1, displayName: '负责人', email: null, status: 'active' },
    members: [
      {
        userId: 3,
        role: 'member',
        displayName: '成员甲',
        email: 'a@example.test',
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

describe('TeamMembers 治理入口', () => {
  beforeEach(() => {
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

  it('owner 可以把成员设为维护者', async () => {
    getMock.mockResolvedValue(team())
    renderMembers()

    const button = await screen.findByRole('button', { name: '设为维护者 成员甲' })
    fireEvent.click(button)

    await waitFor(() =>
      expect(addMemberMock).toHaveBeenCalledWith({ teamId: 1, userId: 3, role: 'maintainer' }),
    )
  })

  it('owner 可以把维护者降为成员', async () => {
    getMock.mockResolvedValue(
      team({
        members: [
          {
            userId: 3,
            role: 'maintainer',
            displayName: '成员甲',
            email: 'a@example.test',
            status: 'active',
          },
        ],
      }),
    )
    renderMembers()

    const button = await screen.findByRole('button', { name: '设为成员 成员甲' })
    fireEvent.click(button)

    await waitFor(() =>
      expect(addMemberMock).toHaveBeenCalledWith({ teamId: 1, userId: 3, role: 'member' }),
    )
  })

  it('非 owner 看不到角色与成员治理入口', async () => {
    getMock.mockResolvedValue(team({ canGovern: false }))
    renderMembers()

    await screen.findByText('成员甲')
    expect(screen.queryByRole('button', { name: '设为维护者 成员甲' })).not.toBeInTheDocument()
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

    const button = await screen.findByRole('button', { name: '设为维护者 成员甲' })
    fireEvent.click(button)
    await waitFor(() => expect(getMock.mock.calls.length).toBeGreaterThanOrEqual(2))
    await new Promise((resolve) => setTimeout(resolve, 0))

    // Gitea 读仍 pending；第二次操作不能被 pending 吞掉。
    fireEvent.click(button)
    await waitFor(() => expect(addMemberMock).toHaveBeenCalledTimes(2))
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
    fireEvent.click(screen.getByRole('button', { name: '设为维护者 成员甲' }))
    expect(await screen.findByText('刷新失败')).toBeInTheDocument()
  })

  it('Gitea 同步失败对所有成员可见，重试仅负责人', async () => {
    getMock.mockResolvedValue(team({ canGovern: false }))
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
      message: '内置 Git 还没有配置完成，请联系管理员。',
    })
    const second = renderMembers()
    expect(await screen.findByText('内置 Git 还没有配置完成，请联系管理员。')).toBeInTheDocument()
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

    fireEvent.click(await screen.findByRole('button', { name: '设为维护者 成员甲' }))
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
    fireEvent.click(await screen.findByRole('button', { name: '设为维护者 成员甲' }))
    await waitFor(() => expect(giteaAccessMock.mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(await screen.findByText('第二次失败')).toBeInTheDocument()
  })
})
