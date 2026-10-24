import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamMembers } from '@/pages/teams/members'
import { useAgentStore } from '@/services/agent-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

const { getMock, addMemberMock, removeMemberMock, addAgentMock, removeAgentMock } = vi.hoisted(
  () => ({
    getMock: vi.fn(),
    addMemberMock: vi.fn(),
    removeMemberMock: vi.fn(),
    addAgentMock: vi.fn(),
    removeAgentMock: vi.fn(),
  }),
)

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

  it('有库或任务时禁用删除并说明原因', async () => {
    getMock.mockResolvedValue(team({ repoCount: 2, taskCount: 3 }))
    renderMembers()

    const button = await screen.findByRole('button', { name: '删除团队' })
    expect(button).toBeDisabled()
    expect(screen.getByText('仍有 2 个代码库、3 个任务，不能删除')).toBeInTheDocument()
  })
})
