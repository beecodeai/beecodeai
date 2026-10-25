import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamDetail } from '@/pages/teams/detail'
import { useCredentialStore } from '@/services/credential-store'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

const { getMock, removeMock, updateMock, removeMemberMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  removeMock: vi.fn(),
  updateMock: vi.fn(),
  removeMemberMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    team: {
      get: getMock,
      delete: removeMock,
      update: updateMock,
      removeMember: removeMemberMock,
    },
    repo: { list: vi.fn().mockResolvedValue([]) },
    user: { list: vi.fn().mockResolvedValue([]) },
    credential: { list: vi.fn().mockResolvedValue([]) },
  }),
}))
vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () => ({ user: { id: 2 } }),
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
    memberCount: 1,
    memoryCount: 7,
    canGovern: true,
    owner: { userId: 1, displayName: '负责人', email: null, status: 'active' },
    members: [],
    agents: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={['/teams/1']}>
      <Routes>
        <Route path="/teams/:id" element={<TeamDetail />} />
        <Route path="/teams/:id/memories" element={<div>memories page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('TeamDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useRepoStore.setState({ repos: [], loading: false, error: null })
    useTeamStore.setState({ teams: [], loading: false, error: null })
    useCredentialStore.getState().reset()
    useUserStore.setState({ users: [], loading: false, error: null })
  })

  it('有关联卡片：成员/凭证/记忆计数与入口', async () => {
    getMock.mockResolvedValue(team())
    renderDetail()

    expect(await screen.findByText('关联')).toBeInTheDocument()
    expect(screen.getByText('1 位用户 · 0 个智能体')).toBeInTheDocument()
    expect(await screen.findByText('0 个可用凭证')).toBeInTheDocument()
    expect(screen.getByText('7')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /记忆/ }))
    expect(await screen.findByText('memories page')).toBeInTheDocument()
  })

  it('有代码库时禁用删除并只说明代码库数量', async () => {
    getMock.mockResolvedValue(team({ repoCount: 4, taskCount: 4 }))
    renderDetail()

    fireEvent.click(await screen.findByRole('button', { name: '删除团队' }))
    const buttons = await screen.findAllByRole('button', { name: '删除团队' })
    const button = buttons[buttons.length - 1]!
    expect(button).toBeDisabled()
    expect(screen.getByText(/仍有 4 个代码库，不能删除/)).toBeInTheDocument()
    expect(screen.queryByText(/个任务/)).not.toBeInTheDocument()
  })

  it('只剩软删库遗留任务时可删除', async () => {
    getMock.mockResolvedValue(team({ repoCount: 0, taskCount: 4 }))
    renderDetail()

    fireEvent.click(await screen.findByRole('button', { name: '删除团队' }))
    const buttons = await screen.findAllByRole('button', { name: '删除团队' })
    const button = buttons[buttons.length - 1]!
    await waitFor(() => expect(button).toBeEnabled())
    expect(screen.queryByText(/仍有 .*不能删除/)).not.toBeInTheDocument()
  })

  it('没有代码库时可删除', async () => {
    getMock.mockResolvedValue(team())
    renderDetail()

    fireEvent.click(await screen.findByRole('button', { name: '删除团队' }))
    const buttons = await screen.findAllByRole('button', { name: '删除团队' })
    const button = buttons[buttons.length - 1]!
    await waitFor(() => expect(button).toBeEnabled())
    expect(screen.queryByText(/仍有 .*不能删除/)).not.toBeInTheDocument()
  })

  it('成员不是负责人时显示退出团队，确认后调用 removeMember', async () => {
    getMock.mockResolvedValue(team({ canGovern: false, ownerUserId: 1 }))
    renderDetail()

    fireEvent.click(await screen.findByRole('button', { name: '退出团队' }))
    removeMemberMock.mockResolvedValue({ removed: true })
    const buttons = await screen.findAllByRole('button', { name: '退出团队' })
    fireEvent.click(buttons[buttons.length - 1]!)
    await waitFor(() => expect(removeMemberMock).toHaveBeenCalledWith({ teamId: 1, userId: 2 }))
  })

  it('负责人可以编辑名称/描述/负责人并保存', async () => {
    getMock.mockResolvedValue(team())
    updateMock.mockResolvedValue(team({ name: '新名字' }))
    renderDetail()

    const name = await screen.findByDisplayValue('验收团队')
    fireEvent.change(name, { target: { value: '新名字' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() =>
      expect(updateMock).toHaveBeenCalledWith(expect.objectContaining({ id: 1, name: '新名字' })),
    )
  })
})
