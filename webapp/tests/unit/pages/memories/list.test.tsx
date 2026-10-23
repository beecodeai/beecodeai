import { fireEvent, render, screen } from '@testing-library/react'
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
import { RepoMemories, UserMemories } from '@/pages/memories/list'
import { useRepoStore } from '@/services/repo-store'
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

function renderUser(userId = 1) {
  return render(
    <MemoryRouter initialEntries={[`/users/${userId}/memories`]}>
      <Routes>
        <Route path="/users/:userId/memories" element={<UserMemories />} />
        <Route path="/memories/:id" element={<StateProbe />} />
      </Routes>
    </MemoryRouter>,
  )
}

function renderRepo(repoId = 7) {
  return render(
    <MemoryRouter initialEntries={[`/repos/${repoId}/memories`]}>
      <Routes>
        <Route path="/repos/:repoId/memories" element={<RepoMemories />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('MemoryList', () => {
  beforeEach(() => {
    mocks.list.mockReset()
    useUserStore.setState({ users: [], loading: false, error: null })
    useRepoStore.setState({ repos: [], loading: false, error: null })
  })

  it('groups quotes by status, expands verified/unverified, and folds deleted by default', async () => {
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
    renderUser()

    expect(await screen.findByText('已验证规则')).toBeInTheDocument()
    expect(screen.getByText('未验证规则')).toBeInTheDocument()
    expect(screen.queryByText('草稿规则')).not.toBeInTheDocument()
    expect(screen.queryByText('已遗忘规则')).not.toBeInTheDocument()
    expect(screen.queryByText('已删除规则')).not.toBeInTheDocument()
    expect(screen.queryByText('已删草稿')).not.toBeInTheDocument()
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

  it('shows the empty state without rendering empty groups', async () => {
    mocks.list.mockResolvedValue([])
    renderUser()

    expect(await screen.findByText('还没有记忆')).toBeInTheDocument()
    expect(screen.queryByText('已验证')).not.toBeInTheDocument()
  })

  it('titles another user’s list, skips deleted, and passes read-only context to the detail', async () => {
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
    renderUser(2)

    expect(await screen.findByRole('heading', { name: '张三的记忆' })).toBeInTheDocument()
    expect(mocks.list).toHaveBeenCalledWith({ userId: 2, kind: 'quote', status: 'all' })
    fireEvent.click(screen.getByText('他人规则'))
    expect(screen.getByText('canManage:false')).toBeInTheDocument()
  })

  it('renders repo memories with deleted included and passes manage context', async () => {
    useRepoStore.setState({
      repos: [{ id: 7, name: 'beecodeai' }] as never,
      loading: false,
      error: null,
    })
    mocks.list.mockResolvedValue([
      entry({ id: 9, status: 'unverified', content: '库规则', scope: 'repo' }),
    ])
    renderRepo(7)

    expect(await screen.findByRole('heading', { name: 'beecodeai的记忆' })).toBeInTheDocument()
    expect(screen.getByText('库规则')).toBeInTheDocument()
    expect(mocks.list).toHaveBeenCalledWith({
      repoId: 7,
      kind: 'quote',
      status: 'all',
      includeDeleted: true,
    })
  })

  it('renders row metadata with the active reinforce count and relative time', async () => {
    mocks.list.mockResolvedValue([
      entry({ id: 1, status: 'verified', content: '规则', reinforceCount: 3 }),
    ])
    renderUser()

    expect(await screen.findByText(/强化 3 ·/)).toBeInTheDocument()
  })
})
