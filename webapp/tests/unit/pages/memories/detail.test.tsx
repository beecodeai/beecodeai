import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ get: vi.fn(), remove: vi.fn(), restore: vi.fn() }))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ memory: { get: mocks.get, delete: mocks.remove, restore: mocks.restore } }),
}))

import type { MemoryEntry, MemoryGetResult } from '@/lib/schemas/memories-api'
import { MemoryDetailPage } from '@/pages/memories/detail'
import { useUserStore } from '@/services/user-store'

function entry(overrides: Partial<MemoryEntry>): MemoryEntry {
  return {
    id: 1,
    kind: 'quote',
    status: 'verified',
    parentId: null,
    scope: 'user',
    content: '规则正文',
    background: '当时背景',
    exposition: '理由正文',
    sourceEventId: 1,
    sourceTaskId: 601,
    sourceTaskTitle: '任务甲',
    sourceText: '人类原话',
    sourceUserId: null,
    reinforceCount: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    deletedAt: null,
    selfDeleted: false,
    deletedReason: null,
    ...overrides,
  }
}

function result(overrides: Partial<MemoryGetResult>): MemoryGetResult {
  return {
    entry: entry({}),
    children: [],
    deletedChildren: [],
    parent: null,
    source: {
      eventId: 1,
      taskId: 601,
      taskTitle: '任务甲',
      text: '人类原话',
      userId: null,
      createdAt: 1,
    },
    ...overrides,
  }
}

function renderDetail(id = 1, canManage?: boolean) {
  const initialEntry =
    canManage === undefined
      ? `/memories/${id}`
      : { pathname: `/memories/${id}`, state: { canManage } }
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/memories/:id" element={<MemoryDetailPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('MemoryDetailPage', () => {
  beforeEach(() => {
    mocks.get.mockReset()
    mocks.remove.mockReset().mockResolvedValue({})
    mocks.restore.mockReset().mockResolvedValue({ id: 1, kind: 'quote', status: 'unverified' })
    useUserStore.setState({ users: [], loading: false, error: null })
  })

  it('renders a quote with children, active reinforces first and draft badges', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({ kind: 'quote', status: 'verified', reinforceCount: 1 }),
        children: [
          {
            id: 11,
            kind: 'reinforce',
            status: 'active',
            content: '生效强化',
            background: '',
            exposition: '',
            sourceTaskId: 601,
            sourceTaskTitle: '任务甲',
            createdAt: 1,
          },
          {
            id: 12,
            kind: 'reinforce',
            status: 'draft',
            content: '草稿强化',
            background: '',
            exposition: '',
            sourceTaskId: 601,
            sourceTaskTitle: null,
            createdAt: 2,
          },
          {
            id: 13,
            kind: 'forgot',
            status: 'draft',
            content: '遗忘草稿',
            background: '',
            exposition: '',
            sourceTaskId: 601,
            sourceTaskTitle: null,
            createdAt: 3,
          },
        ],
      }),
    )
    renderDetail()

    expect(await screen.findByText('规则正文')).toBeInTheDocument()
    expect(screen.getByText('已验证')).toBeInTheDocument()
    expect(screen.getByText('强化 1')).toBeInTheDocument()
    expect(screen.getByText('理论内涵')).toBeInTheDocument()
    expect(screen.getByText('历史背景')).toBeInTheDocument()
    expect(screen.getByText('来源')).toBeInTheDocument()
    expect(screen.getByText('强化记录 1')).toBeInTheDocument()
    expect(screen.getByText('生效强化')).toBeInTheDocument()
    expect(screen.getByText('草稿强化')).toBeInTheDocument()
    expect(screen.getByText('来自 任务甲')).toBeInTheDocument()
    expect(screen.getByText('遗忘记录')).toBeInTheDocument()
    expect(screen.getAllByText('草稿 · 暂不生效').length).toBeGreaterThan(0)
    // mention 直达无入口上下文：不显示删除（只读）
    expect(screen.queryByRole('button', { name: '删除这条记忆' })).not.toBeInTheDocument()
  })

  it('renders deleted reinforces on a live quote as a separate group', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({ kind: 'quote', status: 'verified', reinforceCount: 1 }),
        children: [
          {
            id: 11,
            kind: 'reinforce',
            status: 'active',
            content: '生效强化',
            background: '',
            exposition: '',
            sourceTaskId: 601,
            sourceTaskTitle: '任务甲',
            createdAt: 1,
          },
        ],
        deletedChildren: [
          {
            id: 12,
            kind: 'reinforce',
            status: 'active',
            content: '被删强化',
            background: '',
            exposition: '',
            sourceTaskId: 602,
            sourceTaskTitle: '任务乙',
            createdAt: 2,
          },
        ],
      }),
    )
    renderDetail(1, true)

    expect(await screen.findByText('已删除的强化 1')).toBeInTheDocument()
    expect(screen.getByText('被删强化')).toBeInTheDocument()
    expect(screen.getByText('已删除')).toBeInTheDocument()
  })

  it('deletes a quote after confirming in the drawer and promises recovery', async () => {
    mocks.get.mockResolvedValue(result({}))
    renderDetail(1, true)

    fireEvent.click(await screen.findByRole('button', { name: '删除这条记忆' }))
    expect(await screen.findByText('删除这条记忆？')).toBeInTheDocument()
    expect(screen.getByText(/可以在「已删除」里恢复/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '删除' }))

    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith(1))
  })

  it('restores a capacity-evicted quote from the deleted detail', async () => {
    mocks.get
      .mockResolvedValueOnce(
        result({
          entry: entry({
            status: 'unverified',
            deletedAt: 123,
            selfDeleted: true,
            deletedReason: 'evicted',
            reinforceCount: 0,
          }),
        }),
      )
      .mockResolvedValueOnce(result({ entry: entry({ status: 'unverified', reinforceCount: 0 }) }))
    renderDetail(1, true)

    expect(await screen.findByText('系统已自动淘汰这条记忆')).toBeInTheDocument()
    expect(
      screen.getByText('记忆容量满时，系统淘汰了零召回且最久未活动的一条。'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '恢复这条记忆' }))

    await waitFor(() => expect(mocks.restore).toHaveBeenCalledWith(1))
    expect(await screen.findByRole('button', { name: '删除这条记忆' })).toBeInTheDocument()
    expect(mocks.get).toHaveBeenCalledTimes(2)
  })

  it('restores a deleted reinforce with its own label', async () => {
    mocks.get
      .mockResolvedValueOnce(
        result({
          entry: entry({
            id: 12,
            kind: 'reinforce',
            status: 'active',
            parentId: 1,
            deletedAt: 123,
            selfDeleted: true,
            deletedReason: 'manual',
          }),
          parent: { id: 1, kind: 'quote', content: '父规则摘要' },
        }),
      )
      .mockResolvedValueOnce(
        result({
          entry: entry({ id: 12, kind: 'reinforce', status: 'active', parentId: 1 }),
          parent: { id: 1, kind: 'quote', content: '父规则摘要' },
        }),
      )
    renderDetail(12, true)

    expect(await screen.findByText('这条强化已被删除')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '恢复这条强化' }))
    await waitFor(() => expect(mocks.restore).toHaveBeenCalledWith(12))
  })

  it('shows redundant-reinforce copy for a capacity-evicted reinforce', async () => {
    mocks.get
      .mockResolvedValueOnce(
        result({
          entry: entry({
            id: 12,
            kind: 'reinforce',
            status: 'active',
            parentId: 1,
            deletedAt: 123,
            selfDeleted: true,
            deletedReason: 'evicted',
          }),
          parent: { id: 1, kind: 'quote', content: '父规则摘要' },
        }),
      )
      .mockResolvedValueOnce(
        result({
          entry: entry({ id: 12, kind: 'reinforce', status: 'active', parentId: 1 }),
          parent: { id: 1, kind: 'quote', content: '父规则摘要' },
        }),
      )
    renderDetail(12, true)

    expect(await screen.findByText('系统已清理这条冗余强化')).toBeInTheDocument()
    expect(
      screen.getByText('记忆容量满时，系统优先清理了所属记忆仍有多条强化的冗余记录。'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '恢复这条强化' }))
    await waitFor(() => expect(mocks.restore).toHaveBeenCalledWith(12))
  })

  it('shows parent-deleted copy and no restore for a live or deleted reinforce', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({
          id: 12,
          kind: 'reinforce',
          status: 'active',
          parentId: 1,
          deletedAt: 123,
          selfDeleted: false,
          deletedReason: 'parent-deleted',
        }),
        parent: { id: 1, kind: 'quote', content: '父规则摘要' },
      }),
    )
    renderDetail(12, true)

    expect(await screen.findByText('所属记忆已删除')).toBeInTheDocument()
    expect(screen.getByText('恢复所属记忆后，这条强化会一起回来。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /恢复/ })).not.toBeInTheDocument()
  })

  it('shows the self-deleted copy when the reinforce was also deleted', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({
          id: 12,
          kind: 'reinforce',
          status: 'active',
          parentId: 1,
          deletedAt: 123,
          selfDeleted: true,
          deletedReason: 'parent-deleted',
        }),
        parent: { id: 1, kind: 'quote', content: '父规则摘要' },
      }),
    )
    renderDetail(12, true)

    expect(await screen.findByText('先恢复所属记忆，再恢复这条强化。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /恢复/ })).not.toBeInTheDocument()
  })

  it('shows parent-forgotten copy without a restore action', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({
          id: 12,
          kind: 'reinforce',
          status: 'active',
          parentId: 1,
          deletedAt: null,
          selfDeleted: false,
          deletedReason: 'parent-forgotten',
        }),
        parent: { id: 1, kind: 'quote', content: '父规则摘要' },
      }),
    )
    renderDetail(12, true)

    expect(await screen.findByText('所属记忆已被遗忘')).toBeInTheDocument()
    expect(screen.getByText('这条强化无法恢复。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /恢复/ })).not.toBeInTheDocument()
  })

  it('shows the generic deleted state for a rejected draft without actions', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({ status: 'draft', deletedAt: 123, selfDeleted: true, deletedReason: null }),
      }),
    )
    renderDetail(1, true)

    expect(await screen.findByText('这条记忆已删除')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /删除|恢复/ })).not.toBeInTheDocument()
  })

  it('keeps a deleted memory read-only without entry context', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({
          status: 'unverified',
          deletedAt: 123,
          selfDeleted: true,
          deletedReason: 'manual',
        }),
      }),
    )
    renderDetail(1)

    expect(await screen.findByText('这条记忆已被删除')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /恢复/ })).not.toBeInTheDocument()
  })

  it('renders a reinforce with a parent navigation card and delete from list context', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({ id: 12, kind: 'reinforce', status: 'draft', parentId: 1 }),
        parent: { id: 1, kind: 'quote', content: '父规则摘要' },
      }),
    )
    renderDetail(12, true)

    expect(await screen.findByText('强化了「父规则摘要」')).toBeInTheDocument()
    expect(screen.getByText('草稿 · 暂不生效')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '删除这条强化' })).toBeInTheDocument()
  })

  it('renders a forgotten reinforce badge as withdrawn', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({ id: 12, kind: 'reinforce', status: 'forgotten', parentId: 1 }),
        parent: { id: 1, kind: 'quote', content: '父规则摘要' },
      }),
    )
    renderDetail(12)

    expect(await screen.findByText('已撤回')).toBeInTheDocument()
  })

  it('renders a forgotten quote without a delete action and with a forget navigation card', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({ id: 13, kind: 'forgot', status: 'active', parentId: 1 }),
        parent: { id: 1, kind: 'quote', content: '规则摘要' },
      }),
    )
    renderDetail(13)

    expect(await screen.findByText('遗忘了「规则摘要」')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /删除/ })).not.toBeInTheDocument()
  })

  it('renders a forgotten reinforce target with a withdrawn navigation card', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({ id: 13, kind: 'forgot', status: 'active', parentId: 12 }),
        parent: { id: 12, kind: 'reinforce', content: '强化摘要' },
      }),
    )
    renderDetail(13)

    expect(await screen.findByText('撤回了「强化摘要」')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /删除/ })).not.toBeInTheDocument()
  })
})
