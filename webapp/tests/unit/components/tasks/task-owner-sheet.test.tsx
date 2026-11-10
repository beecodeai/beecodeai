import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  isTeamVisibleHuman,
  selectOwnerCandidates,
  TaskOwnerSheet,
} from '@/components/tasks/task-owner-sheet'
import type { HumanUser } from '@/lib/sdk/modules/auth'

function user(id: number, displayName: string): HumanUser {
  return {
    id,
    account: `${displayName.toLowerCase()}@example.com`,
    displayName,
    status: 'active',
    isSuperAdmin: false,
    createdAt: 1,
    updatedAt: 1,
  }
}

const alice = user(1, 'Alice')
const bob = user(2, 'Bob')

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
    const members = [alice.id, bob.id]

    expect(selectOwnerCandidates(users, members, bob.id).map((item) => item.id)).toEqual([alice.id])
    expect(selectOwnerCandidates(users, members, null).map((item) => item.id)).toEqual([
      alice.id,
      bob.id,
    ])
  })

  it('isTeamVisibleHuman 只放行 active 且属于团队的 Human', () => {
    const members = [alice.id, bob.id]
    const carol = user(3, 'Carol')
    const root = { ...user(4, 'Root'), isSuperAdmin: true }

    expect(isTeamVisibleHuman(alice, members)).toBe(true)
    expect(isTeamVisibleHuman(bob, members)).toBe(true)
    expect(isTeamVisibleHuman(carol, members)).toBe(false)
    expect(isTeamVisibleHuman(root, members)).toBe(true)
    expect(isTeamVisibleHuman({ ...carol, status: 'disabled' }, members)).toBe(false)
    expect(isTeamVisibleHuman({ ...carol, status: 'disabled', isSuperAdmin: true }, members)).toBe(
      false,
    )
    expect(isTeamVisibleHuman(alice, undefined)).toBe(false)
    expect(isTeamVisibleHuman(root, undefined)).toBe(true)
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
