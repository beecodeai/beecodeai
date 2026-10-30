import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  navigate: vi.fn(),
  onClose: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ memory: { get: mocks.get } }),
}))

vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router')
  return { ...actual, useNavigate: () => mocks.navigate }
})

import { MemorySheet } from '@/components/memory/memory-sheet'
import type { MemoryEntry, MemoryGetResult } from '@/lib/schemas/memories-api'
import { SdkError } from '@/lib/sdk/errors'
import { consumeOverlayBack } from '@/navigation/overlay-back'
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

function renderSheet() {
  return render(<MemorySheet memoryId={1} onClose={mocks.onClose} />)
}

afterEach(() => {
  cleanup()
  while (consumeOverlayBack()) {
    // 清空覆盖层返回注册表，避免用例之间互相消费
  }
})

beforeEach(() => {
  mocks.get.mockReset()
  mocks.navigate.mockReset()
  mocks.onClose.mockReset()
  useUserStore.setState({ users: [], loading: false, error: null })
})

describe('MemorySheet', () => {
  it('renders a read-only quote with centered title, fixed full-page entry and no management', async () => {
    mocks.get.mockResolvedValue(result({}))
    renderSheet()

    expect(await screen.findByText('规则正文')).toBeInTheDocument()
    expect(screen.getByText('理由正文')).toBeInTheDocument()
    expect(screen.getByText('当时背景')).toBeInTheDocument()
    expect(screen.getByText('人类原话')).toBeInTheDocument()
    expect(screen.getByText('未知用户')).toBeInTheDocument()

    const title = screen.getByRole('heading', { name: '记忆' })
    expect(title.parentElement).toHaveClass('text-center', 'sm:text-center')

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveClass('min-h-[30vh]', 'max-h-[85vh]')

    expect(screen.getByRole('button', { name: '查看完整记忆' })).toBeInTheDocument()
    expect(screen.queryByText('删除这条记忆')).not.toBeInTheDocument()
    expect(screen.queryByText(/强化记录/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '查看完整记忆' }))
    expect(mocks.onClose).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).toHaveBeenCalledWith('/memories/1')
  })

  it('shows a reinforce parent relationship and opens the parent page', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({
          kind: 'reinforce',
          status: 'active',
          parentId: 10,
          content: '强化正文',
          reinforceCount: 0,
        }),
        parent: { id: 10, kind: 'quote', content: '不要过度设计，先从用户场景出发' },
      }),
    )
    renderSheet()

    expect(await screen.findByText('强化正文')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '强化记录' })).toBeInTheDocument()
    const parent = screen.getByRole('button', { name: /强化了「不要过度设计/ })
    expect(screen.getByRole('button', { name: '查看完整记录' })).toBeInTheDocument()

    fireEvent.click(parent)
    expect(mocks.onClose).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).toHaveBeenCalledWith('/memories/10')
  })

  it('opens the source task and closes the sheet first', async () => {
    mocks.get.mockResolvedValue(result({}))
    renderSheet()

    fireEvent.click(await screen.findByRole('button', { name: '任务甲' }))
    expect(mocks.onClose).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).toHaveBeenCalledWith('/home/tasks/601')
  })

  it('shows the deletion reason without a restore action', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({
          deletedAt: Date.now(),
          deletedReason: 'evicted',
          content: '被淘汰的记忆',
        }),
      }),
    )
    renderSheet()

    expect(await screen.findByText('系统已自动淘汰这条记忆')).toBeInTheDocument()
    expect(screen.getByText(/系统淘汰了价值最低/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '恢复这条记忆' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看完整记忆' })).toBeInTheDocument()
  })

  it('explains an unavailable parent without offering recovery', async () => {
    mocks.get.mockResolvedValue(
      result({
        entry: entry({
          kind: 'reinforce',
          status: 'active',
          parentId: 10,
          deletedAt: Date.now(),
          deletedReason: 'parent-deleted',
          selfDeleted: true,
          content: '失去父条目的强化',
          reinforceCount: 0,
        }),
        parent: { id: 10, kind: 'quote', content: '父条内容' },
      }),
    )
    renderSheet()

    expect(await screen.findByText('所属记忆已删除')).toBeInTheDocument()
    expect(screen.getByText(/先恢复所属记忆/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /所属记忆「父条内容」/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '恢复这条强化' })).not.toBeInTheDocument()
  })

  it('shows an error without the full-page entry, then retries', async () => {
    mocks.get
      .mockRejectedValueOnce(new SdkError('记忆不存在', 404, 'ObjectNotFound'))
      .mockResolvedValueOnce(result({ entry: entry({ content: '重试后的正文' }) }))
    renderSheet()

    expect(
      await screen.findByText('记忆不存在或已删除（错误码：ObjectNotFound）'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看完整记忆' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('重试后的正文')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '查看完整记忆' })).toBeInTheDocument(),
    )
  })
})
