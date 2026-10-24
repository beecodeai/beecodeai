import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ list: vi.fn() }))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ memory: { list: mocks.list } }),
}))

vi.mock('@/app/app-controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/app-controller')>()
  return {
    ...actual,
    useOptionalAppRuntime: () => ({ user: { id: 1, isSuperAdmin: false } }),
  }
})

import type { MemoryEntryLite } from '@/lib/schemas/memories-api'
import { MemoriesPage, UserMemories } from '@/pages/memories/list'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

function team(id: number, name: string) {
  return {
    id,
    name,
    description: null,
    ownerUserId: 1,
    repoCount: 0,
    openTaskCount: 0,
    canGovern: true,
    createdAt: 1,
    updatedAt: 1,
  }
}

function entry(overrides: Partial<MemoryEntryLite>): MemoryEntryLite {
  return {
    id: 1,
    kind: 'quote',
    status: 'unverified',
    parentId: null,
    scope: 'user',
    content: '',
    reinforceCount: 0,
    createdAt: Date.now(),
    sourceTaskId: 1,
    sourceTaskTitle: null,
    deletedAt: null,
    ...overrides,
  }
}

function StateProbe() {
  const location = useLocation()
  const state = location.state as { canManage?: boolean } | null
  return <div>canManage:{String(state?.canManage)}</div>
}

function renderMemories(path = '/memories') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/memories" element={<MemoriesPage />} />
        <Route path="/memories/:id" element={<StateProbe />} />
        <Route path="/users/:userId/memories" element={<UserMemories />} />
        <Route path="/teams" element={<div>teams page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('MemoriesPage', () => {
  beforeEach(() => {
    mocks.list.mockReset()
    useUserStore.setState({ users: [], loading: false, error: null })
    useTeamStore.setState({
      teams: [team(7, 'beecodeai')],
      activeTeamId: -2,
      loading: false,
      error: null,
    })
  })

  it('默认「我的」tab：按状态分组，只把 item 状态映射进分组', async () => {
    mocks.list.mockResolvedValue([
      entry({ id: 1, status: 'verified', content: '已验证规则' }),
      entry({ id: 2, status: 'unverified', content: '未验证规则' }),
      entry({ id: 3, status: 'draft', content: '草稿规则' }),
      entry({ id: 4, status: 'forgotten', content: '已遗忘规则' }),
      entry({
        id: 5,
        status: 'unverified',
        content: '已删除规则',
        deletedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
      }),
      entry({ id: 6, status: 'draft', content: '已删草稿', deletedAt: Date.now() }),
    ])
    renderMemories()

    expect(await screen.findByText('已验证规则')).toBeInTheDocument()
    expect(screen.getByText('未验证规则')).toBeInTheDocument()
    expect(screen.queryByText('草稿规则')).not.toBeInTheDocument()
    expect(screen.queryByText('已遗忘规则')).not.toBeInTheDocument()
    expect(screen.queryByText('已删除规则')).not.toBeInTheDocument()
    expect(mocks.list).toHaveBeenCalledWith({
      userId: 1,
      kind: 'quote',
      status: 'all',
      includeDeleted: true,
    })

    fireEvent.click(screen.getByRole('button', { name: /草稿 · 暂不生效/ }))
    expect(screen.getByText('草稿规则')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /已删除/ }))
    expect(screen.getByText('已删除规则')).toBeInTheDocument()
    expect(screen.getByText(/已删除 · 2 天前/)).toBeInTheDocument()
    expect(screen.queryByText('已删草稿')).not.toBeInTheDocument()
  })

  it('我的空态、tab 切换和团队空态', async () => {
    mocks.list.mockResolvedValue([])
    renderMemories()
    expect(await screen.findByText('还没有记忆')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '我的' })).toHaveAttribute('aria-selected', 'true')

    useTeamStore.setState({
      teams: [],
      activeTeamId: -2,
      loading: false,
      error: null,
    })
    fireEvent.click(screen.getByRole('tab', { name: /团队/ }))
    expect(await screen.findByText('还没有团队，团队记忆需要先创建团队')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '去团队' })).toBeInTheDocument()
  })

  it('?team 默认打开团队 tab，并用 teamId 拉团队记忆', async () => {
    mocks.list.mockResolvedValue([
      entry({ id: 9, status: 'unverified', content: '团队规则', scope: 'team' }),
    ])
    renderMemories('/memories?team=7')

    expect(await screen.findByText('团队规则')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /团队：beecodeai/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(mocks.list).toHaveBeenCalledWith({
      teamId: 7,
      kind: 'quote',
      status: 'all',
      includeDeleted: true,
    })
  })

  it('团队 tab 多团队时打开选择层，选中后切换到对应 teamId', async () => {
    useTeamStore.setState({
      teams: [team(7, 'beecodeai'), team(8, 'sample-team-3')],
      activeTeamId: -2,
      loading: false,
      error: null,
    })
    mocks.list.mockResolvedValue([])
    renderMemories()

    fireEvent.click(screen.getByRole('tab', { name: /团队：beecodeai/ }))
    const other = await screen.findByRole('button', { name: 'sample-team-3' })
    fireEvent.click(other)

    await waitFor(() =>
      expect(mocks.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ teamId: 8, kind: 'quote', status: 'all', includeDeleted: true }),
      ),
    )
    expect(screen.getByText('团队：sample-team-3')).toBeInTheDocument()
  })

  it('他人个人记忆：标题只读、不显示团队 tab', async () => {
    useUserStore.setState({
      users: [
        {
          id: 2,
          email: 'two@example.test',
          displayName: '张三',
          status: 'active',
          isSuperAdmin: false,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
      loading: false,
      error: null,
    })
    mocks.list.mockResolvedValue([entry({ id: 5, status: 'verified', content: '他人规则' })])
    renderMemories('/users/2/memories')

    expect(await screen.findByRole('heading', { name: '张三的记忆' })).toBeInTheDocument()
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
    expect(mocks.list).toHaveBeenCalledWith({ userId: 2, kind: 'quote', status: 'all' })
    fireEvent.click(screen.getByText('他人规则'))
    expect(screen.getByText('canManage:false')).toBeInTheDocument()
  })

  it('渲染行元信息：active 强化数与相对时间', async () => {
    mocks.list.mockResolvedValue([
      entry({ id: 1, status: 'verified', content: '规则', reinforceCount: 3 }),
    ])
    renderMemories()

    expect(await screen.findByText(/强化 3 ·/)).toBeInTheDocument()
  })
})
