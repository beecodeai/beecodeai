import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  isRepoVisibleHuman,
  selectOwnerCandidates,
  TaskOwnerSheet,
} from '@/components/tasks/task-owner-sheet'
import type { HumanUser } from '@/lib/sdk/modules/auth'
import type { RepoConfig } from '@/services/repo-store'

function user(id: number, displayName: string): HumanUser {
  return {
    id,
    email: `${displayName.toLowerCase()}@example.com`,
    displayName,
    status: 'active',
    isSuperAdmin: false,
    createdAt: 1,
    updatedAt: 1,
  }
}

const alice = user(1, 'Alice')
const bob = user(2, 'Bob')

function repo(overrides: Partial<RepoConfig> = {}): RepoConfig {
  return {
    id: 1,
    ownerUserId: null,
    name: 'R',
    repoType: 'git',
    computerId: null,
    gitUrl: null,
    branch: 'main',
    description: null,
    subdirectory: null,
    localPath: null,
    allowInitScript: false,
    initSh: null,
    workdirCacheJson: null,
    initSource: 'repo_file',
    workdirCacheSource: 'repo_file',
    credentialIds: [],
    canManage: true,
    canGovern: true,
    pinnedAt: null,
    agents: [],
    members: [],
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    ...overrides,
  }
}

function renderSheet(props: Partial<Parameters<typeof TaskOwnerSheet>[0]> = {}) {
  const handlers = {
    onSelect: vi.fn(),
    onClear: vi.fn(),
    onClose: vi.fn(),
  }
  render(
    <TaskOwnerSheet
      visible
      owner={null}
      candidates={[]}
      submitting={false}
      {...handlers}
      {...props}
    />,
  )
  return handlers
}

describe('TaskOwnerSheet', () => {
  it('shows the current owner and clears it', () => {
    const handlers = renderSheet({ owner: alice, candidates: [bob] })

    expect(screen.getByText('当前负责人')).toBeInTheDocument()
    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.getByText('转交给')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '移除' }))
    expect(handlers.onClear).toHaveBeenCalledTimes(1)
  })

  it('lists candidates and transfers the owner', () => {
    const handlers = renderSheet({ owner: alice, candidates: [bob] })

    fireEvent.click(screen.getByText('Bob'))
    expect(handlers.onSelect).toHaveBeenCalledWith(bob.id)
  })

  it('shows only the picker when there is no owner', () => {
    renderSheet({ owner: null, candidates: [alice] })

    expect(screen.queryByText('当前负责人')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '移除' })).not.toBeInTheDocument()
    expect(screen.getByText('选择负责人')).toBeInTheDocument()
  })

  it('shows the empty state with no candidates', () => {
    renderSheet({ owner: null, candidates: [] })

    expect(screen.getByText('没有可转交的用户')).toBeInTheDocument()
  })

  it('excludes the current owner from transfer candidates', () => {
    const users = [alice, bob]
    const r = repo({
      ownerUserId: alice.id,
      members: [{ userId: bob.id, role: 'member', displayName: 'Bob', status: 'active' }],
    })

    expect(selectOwnerCandidates(users, r, bob.id).map((item) => item.id)).toEqual([alice.id])
    expect(selectOwnerCandidates(users, r, null).map((item) => item.id)).toEqual([alice.id, bob.id])
  })

  it('isRepoVisibleHuman 只放行 active 且可见该 Repo 的 Human', () => {
    const r = repo({
      ownerUserId: alice.id,
      members: [{ userId: bob.id, role: 'member', displayName: 'Bob', status: 'active' }],
    })
    const carol = user(3, 'Carol')
    const root = { ...user(4, 'Root'), isSuperAdmin: true }

    expect(isRepoVisibleHuman(alice, r)).toBe(true)
    expect(isRepoVisibleHuman(bob, r)).toBe(true)
    expect(isRepoVisibleHuman(carol, r)).toBe(false)
    expect(isRepoVisibleHuman(root, r)).toBe(true)
    expect(isRepoVisibleHuman({ ...carol, status: 'disabled' }, r)).toBe(false)
    expect(isRepoVisibleHuman({ ...carol, status: 'disabled', isSuperAdmin: true }, r)).toBe(false)
    expect(isRepoVisibleHuman(alice, undefined)).toBe(false)
    expect(isRepoVisibleHuman(root, undefined)).toBe(true)
  })

  it('marks the current user in both the owner and candidate rows', () => {
    renderSheet({ owner: alice, candidates: [bob], currentUserId: alice.id })
    expect(screen.getByText('Alice（我）')).toBeInTheDocument()
  })

  it('marks the current user in the candidate row', () => {
    renderSheet({ owner: alice, candidates: [bob], currentUserId: bob.id })
    expect(screen.getByText('Bob（我）')).toBeInTheDocument()
  })

  it('进行中（canClear=false）时隐藏「移除负责人」', () => {
    renderSheet({ owner: alice, candidates: [bob], canClear: false })
    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '移除' })).not.toBeInTheDocument()
  })
})

describe('TaskOwnerSheet 失权标记', () => {
  it('当前负责人行保留「已失权」文字，且不新增说明行', () => {
    renderSheet({ owner: alice, candidates: [bob], ownerAccessDenied: true })

    expect(screen.getByText(/Alice · 已失权/)).toBeInTheDocument()
    expect(screen.queryByText(/无法访问本任务/)).not.toBeInTheDocument()
  })

  it('未失权时不加标记', () => {
    renderSheet({ owner: alice, candidates: [bob] })

    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.queryByText(/已失权/)).not.toBeInTheDocument()
  })
})
