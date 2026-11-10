import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ list: vi.fn(), teamGet: vi.fn() }))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ memory: { list: mocks.list }, team: { get: mocks.teamGet } }),
}))

vi.mock('@/app/app-controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/app-controller')>()
  return {
    ...actual,
    useOptionalAppRuntime: () => ({ user: { id: 1, isSuperAdmin: false } }),
  }
})

import type { MemoryEntryLite } from '@/lib/schemas/memories-api'
import { TeamMemories, UserMemories } from '@/pages/memories/list'
import { useUserStore } from '@/services/user-store'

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

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/users/:userId/memories" element={<UserMemories />} />
        <Route path="/teams/:teamId/memories" element={<TeamMemories />} />
        <Route path="/memories/:id" element={<StateProbe />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('memory pages by owner', () => {
  beforeEach(() => {
    mocks.list.mockReset()
    mocks.teamGet.mockReset()
    useUserStore.setState({ users: [], loading: false, error: null })
  })

  it('我的记忆：按状态分组，带 includeDeleted，详情可管理', async () => {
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
    renderAt('/users/1/memories')

    expect(await screen.findByRole('heading', { name: '我的记忆' })).toBeInTheDocument()
    expect(screen.getByText('已验证规则')).toBeInTheDocument()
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
    fireEvent.click(screen.getByText('已验证规则'))
    expect(screen.getByText('canManage:true')).toBeInTheDocument()
  })

  it('我的空态', async () => {
    mocks.list.mockResolvedValue([])
    renderAt('/users/1/memories')
    expect(await screen.findByText('还没有记忆')).toBeInTheDocument()
  })

  it('他人个人记忆：标题只读、不做团队选择', async () => {
    useUserStore.setState({
      users: [
        {
          id: 2,
          account: 'two@example.test',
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
    renderAt('/users/2/memories')

    expect(await screen.findByRole('heading', { name: '张三的记忆' })).toBeInTheDocument()
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
    expect(mocks.list).toHaveBeenCalledWith({ userId: 2, kind: 'quote', status: 'all' })
    fireEvent.click(screen.getByText('他人规则'))
    expect(screen.getByText('canManage:false')).toBeInTheDocument()
  })

  it('团队记忆：标题用团队名，按 teamId 拉取，无全局选择器', async () => {
    mocks.teamGet.mockResolvedValue({ id: 7, name: '验收团队' })
    mocks.list.mockResolvedValue([
      entry({ id: 9, status: 'unverified', content: '团队规则', scope: 'team' }),
    ])
    renderAt('/teams/7/memories')

    expect(await screen.findByRole('heading', { name: '验收团队的记忆' })).toBeInTheDocument()
    expect(screen.getByText('团队规则')).toBeInTheDocument()
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
    expect(mocks.teamGet).toHaveBeenCalledWith({ id: 7 })
    expect(mocks.list).toHaveBeenCalledWith({
      teamId: 7,
      kind: 'quote',
      status: 'all',
      includeDeleted: true,
    })
  })

  it('团队空态和行元信息', async () => {
    mocks.teamGet.mockResolvedValue({ id: 7, name: '验收团队' })
    mocks.list.mockResolvedValue([])
    renderAt('/teams/7/memories')
    expect(await screen.findByText('这个团队还没有记忆')).toBeInTheDocument()
  })

  it('渲染行元信息：active 强化数与相对时间', async () => {
    mocks.list.mockResolvedValue([
      entry({ id: 1, status: 'verified', content: '规则', reinforceCount: 3 }),
    ])
    renderAt('/users/1/memories')
    expect(await screen.findByText(/强化 3 ·/)).toBeInTheDocument()
  })
})
