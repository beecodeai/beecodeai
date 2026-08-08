import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

const list = vi.fn()
const add = vi.fn()
const edit = vi.fn()
const forget = vi.fn()
const restore = vi.fn()
const purge = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ memory: { list, add, edit, forget, restore, purge } }),
}))

import { AgentMemories } from '@/pages/agents/memories'

const state = {
  effective_context: { capacity_chars: 8000, used_chars: 26 },
  memories: [
    {
      id: 1,
      agent_id: 'example',
      content: 'Prefer concise explanations',
      maintained_by: 'human' as const,
      created_task_id: null,
      last_used_task_id: null,
      last_activated_at: 100,
      created_at: 100,
      updated_at: 100,
      deleted_at: null,
      status: 'active' as const,
      rank: 1,
      content_chars: 26,
    },
    {
      id: 2,
      agent_id: 'example',
      content: 'Old experimental lesson',
      maintained_by: 'agent' as const,
      created_task_id: 'task-1',
      last_used_task_id: null,
      last_activated_at: 90,
      created_at: 90,
      updated_at: 90,
      deleted_at: null,
      status: 'overflow' as const,
      rank: 2,
      content_chars: 23,
    },
    {
      id: 3,
      agent_id: 'example',
      content: 'Obsolete preference',
      maintained_by: 'agent' as const,
      created_task_id: 'task-1',
      last_used_task_id: null,
      last_activated_at: 80,
      created_at: 80,
      updated_at: 80,
      deleted_at: 110,
      status: 'forgotten' as const,
      rank: null,
      content_chars: 19,
    },
  ],
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/agents/example/memories']}>
      <Routes>
        <Route path="/agents/:id/memories" element={<AgentMemories />} />
      </Routes>
    </MemoryRouter>,
  )
}

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('AgentMemories', () => {
  it('shows capacity, current statuses, maintainers, and collapsed recoverable memories', async () => {
    list.mockResolvedValue(state)

    renderPage()

    expect(await screen.findByText('Prefer concise explanations')).toBeInTheDocument()
    expect(screen.getByText('26 / 8000 字符')).toBeInTheDocument()
    expect(screen.getByText('已注入')).toBeInTheDocument()
    expect(screen.getByText('未注入')).toBeInTheDocument()
    expect(screen.getByText('Human 管理')).toBeInTheDocument()
    expect(screen.getByText('Agent 学习')).toBeInTheDocument()
    expect(screen.queryByText('Obsolete preference')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /已忘记（可恢复）1/ }))
    expect(screen.getByText('Obsolete preference')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '恢复 Memory 3' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '永久删除 Memory 3' })).toBeInTheDocument()
  })

  it('shows recent activity and source task on cards and in the edit drawer', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(7_200_090)
    list.mockResolvedValue(state)

    renderPage()

    const content = await screen.findByText('Old experimental lesson')
    const card = content.closest('[class*="rounded-lg"]')
    expect(card).not.toBeNull()
    expect(within(card as HTMLElement).getByText('最近活跃 2 小时前')).toBeInTheDocument()
    expect(within(card as HTMLElement).getByText('来源 Task #task-1')).toBeInTheDocument()

    fireEvent.click(within(card as HTMLElement).getByRole('button', { name: '编辑' }))
    const drawer = screen.getByRole('dialog')
    expect(within(drawer).getByText('最近活跃 2 小时前')).toBeInTheDocument()
    expect(within(drawer).getByText('来源 Task #task-1')).toBeInTheDocument()
  })

  it('replaces the complete view with the mutation response', async () => {
    list.mockResolvedValue(state)
    restore.mockResolvedValue({
      ...state,
      memories: state.memories.map((memory) =>
        memory.id === 3
          ? { ...memory, status: 'active' as const, deleted_at: null, rank: 1 }
          : memory,
      ),
      affected_memory_ids: [3],
    })

    renderPage()
    await screen.findByText('Prefer concise explanations')
    fireEvent.click(screen.getByRole('button', { name: /已忘记（可恢复）1/ }))
    fireEvent.click(screen.getByRole('button', { name: '恢复 Memory 3' }))

    await waitFor(() => expect(restore).toHaveBeenCalledWith({ agent_id: 'example', ids: [3] }))
    expect(await screen.findByText('Obsolete preference')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /已忘记（可恢复）1/ })).not.toBeInTheDocument()
  })

  it('adds a Human-managed memory and adopts the returned collection snapshot', async () => {
    list.mockResolvedValue(state)
    const added = {
      ...state.memories[0],
      id: 4,
      content: 'Always verify migrations',
      rank: 1,
    }
    add.mockResolvedValue({
      ...state,
      memories: [added, ...state.memories],
      affected_memory_ids: [4],
    })

    renderPage()
    await screen.findByText('Prefer concise explanations')
    fireEvent.click(screen.getByRole('button', { name: /新增/ }))
    fireEvent.change(screen.getByPlaceholderText('写下值得影响 Agent 未来行为的长期认知'), {
      target: { value: 'Always verify migrations' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(add).toHaveBeenCalledWith({
        agent_id: 'example',
        contents: ['Always verify migrations'],
      }),
    )
    await waitFor(() =>
      expect(screen.getAllByText('Always verify migrations').length).toBeGreaterThan(0),
    )
  })

  it('forgets from the card and exposes the record in the recoverable section', async () => {
    list.mockResolvedValue(state)
    forget.mockResolvedValue({
      ...state,
      memories: state.memories.map((memory) =>
        memory.id === 1
          ? { ...memory, status: 'forgotten' as const, deleted_at: 120, rank: null }
          : memory,
      ),
      affected_memory_ids: [1],
    })

    renderPage()
    const content = await screen.findByText('Prefer concise explanations')
    const card = content.closest('[class*="rounded-lg"]')
    expect(card).not.toBeNull()
    fireEvent.click(within(card as HTMLElement).getByRole('button', { name: '忘记' }))

    await waitFor(() => expect(forget).toHaveBeenCalledWith({ agent_id: 'example', ids: [1] }))
    expect(screen.queryByText('Prefer concise explanations')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /已忘记（可恢复）2/ })).toBeInTheDocument()
  })

  it('collapses unusually long records while keeping the complete text accessible', async () => {
    list.mockResolvedValue({
      ...state,
      memories: [{ ...state.memories[0], content: 'long memory '.repeat(100) }],
    })

    renderPage()

    const expand = await screen.findByRole('button', { name: '展开 Memory 1' })
    fireEvent.click(expand)
    expect(screen.getByRole('button', { name: '收起 Memory 1' })).toBeInTheDocument()
  })
})
