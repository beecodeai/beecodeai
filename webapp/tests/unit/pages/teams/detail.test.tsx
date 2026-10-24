import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamDetail } from '@/pages/teams/detail'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'

const { getMock, removeMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  removeMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    team: { get: getMock, delete: removeMock },
    repo: { list: vi.fn().mockResolvedValue([]) },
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

describe('TeamDetail 删除入口', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useRepoStore.setState({ repos: [], loading: false, error: null })
    useTeamStore.setState({ teams: [], loading: false, error: null })
  })

  it('有代码库时禁用删除并说明原因', async () => {
    getMock.mockResolvedValue(team({ repoCount: 4, taskCount: 4 }))
    renderDetail()

    fireEvent.click(await screen.findByRole('button', { name: '团队操作' }))
    const button = await screen.findByRole('button', { name: '删除团队' })
    expect(button).toBeDisabled()
    expect(screen.getByText('仍有 4 个代码库、4 个任务，不能删除')).toBeInTheDocument()
  })

  it('只有任务时禁用删除并说明任务数', async () => {
    getMock.mockResolvedValue(team({ taskCount: 4 }))
    renderDetail()

    fireEvent.click(await screen.findByRole('button', { name: '团队操作' }))
    const button = await screen.findByRole('button', { name: '删除团队' })
    expect(button).toBeDisabled()
    expect(screen.getByText('仍有 4 个任务，不能删除')).toBeInTheDocument()
  })

  it('无代码库时禁用新建任务并提示', async () => {
    getMock.mockResolvedValue(team())
    renderDetail()

    const button = await screen.findByRole('button', { name: '新建任务' })
    expect(button).toBeDisabled()
    expect(screen.getByText('团队还没有代码库')).toBeInTheDocument()
  })

  it('没有库和任务时可删除', async () => {
    getMock.mockResolvedValue(team())
    renderDetail()

    fireEvent.click(await screen.findByRole('button', { name: '团队操作' }))
    const button = await screen.findByRole('button', { name: '删除团队' })
    await waitFor(() => expect(button).toBeEnabled())
    expect(screen.queryByText(/不能删除/)).not.toBeInTheDocument()
  })

  it('团队记忆入口显示计数并进入记忆页', async () => {
    getMock.mockResolvedValue(team({ memoryCount: 17 }))
    renderDetail()

    const entry = await screen.findByRole('button', { name: /团队记忆/ })
    expect(entry).toHaveTextContent('17')
    fireEvent.click(entry)
    expect(await screen.findByText('memories page')).toBeInTheDocument()
  })
})
