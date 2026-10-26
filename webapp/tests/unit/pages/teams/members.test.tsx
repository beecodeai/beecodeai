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

  it('显示 Gitea 已开通与待首次打开名单', async () => {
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

    await screen.findByText('已开通')
    expect(screen.getByText('1 人 · 可读写')).toBeInTheDocument()
    expect(screen.getByText('成员乙')).toBeInTheDocument()
  })

  it('成员治理后立即刷新 Gitea 段', async () => {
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
      .mockResolvedValueOnce({
        state: 'enabled',
        enabledCount: 2,
        pendingLogins: [],
        unsyncedCount: 0,
        syncError: null,
        message: null,
      })
    renderMembers()

    await screen.findByText('1 人 · 可读写')
    fireEvent.click(await screen.findByRole('button', { name: '设为维护者 成员甲' }))
    await waitFor(() => expect(giteaAccessMock.mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(await screen.findByText('2 人 · 可读写')).toBeInTheDocument()
  })
})
