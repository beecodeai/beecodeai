import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentMemoryState, AgentMemoryView } from '@/lib/schemas/memories-api'
import { SdkError } from '@/lib/sdk/errors'
import { useAgentStore } from '@/services/agent-store'

const { list, add, edit, forget, restore, purge, toastSuccess, toastError } = vi.hoisted(() => ({
  list: vi.fn(),
  add: vi.fn(),
  edit: vi.fn(),
  forget: vi.fn(),
  restore: vi.fn(),
  purge: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ memory: { list, add, edit, forget, restore, purge } }),
}))
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: toastError } }))

import { RepoMemories } from '@/pages/agents/memories'
import { MemoryManagement } from '@/pages/memories/management'

function memory(overrides: Partial<AgentMemoryView>): AgentMemoryView {
  return {
    id: 1,
    scope: 'agent',
    memoryPoolId: 1,
    repoId: null,
    name: 'Concise explanations improve reviews',
    content: 'Prefer concise explanations',
    version: 1,
    createdTaskId: null,
    createdTaskRepoName: null,
    createdAgentId: null,
    lastUsedTaskId: null,
    usedTaskCount: 2,
    lastActivatedAt: 100,
    createdAt: 100,
    updatedAt: 100,
    deletedAt: null,
    status: 'active',
    rank: 1,
    contentTokens: 7,
    reinforceNotes: [],
    ...overrides,
  }
}

const state: AgentMemoryState = {
  effectiveContexts: { agent: { capacityTokens: 16_000, usedTokens: 7, totalTokens: 18_000 } },
  items: [
    memory({
      reinforceNotes: [
        { taskId: 1, note: '用于评审时保持回答简洁', agentId: 5, createdAt: 7_200_090 },
      ],
    }),
    memory({
      id: 2,
      content: 'Old experimental lesson',
      createdTaskId: 1,
      createdTaskRepoName: 'BeeCodeAI',
      lastActivatedAt: 90,
      createdAt: 90,
      updatedAt: 90,
      status: 'overflow',
      rank: 2,
      contentTokens: 6,
      reinforceNotes: [{ taskId: 1, note: '用于旧实验对照', agentId: 999, createdAt: 90 }],
    }),
    memory({
      id: 3,
      content: 'Obsolete preference',
      createdTaskId: 1,
      createdTaskRepoName: 'BeeCodeAI',
      lastActivatedAt: 80,
      createdAt: 80,
      updatedAt: 80,
      deletedAt: 110,
      status: 'forgotten',
      rank: null,
      contentTokens: 5,
      reinforceNotes: [{ taskId: 1, note: '历史强化用途', agentId: 5, createdAt: 70 }],
    }),
  ],
}

function renderAgentPage() {
  return render(
    <MemoryRouter initialEntries={['/memory-pools/1/memories']}>
      <Routes>
        <Route
          path="/memory-pools/:id/memories"
          element={
            <MemoryManagement
              scope="agent"
              ownerId={1}
              title="记忆池 Memory"
              backButton="/memory-pools/1"
            />
          }
        />
      </Routes>
    </MemoryRouter>,
  )
}

function renderRepoPage() {
  return render(
    <MemoryRouter initialEntries={['/repos/7/memories']}>
      <Routes>
        <Route path="/repos/:id/memories" element={<RepoMemories />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  useAgentStore.setState({
    agents: [
      {
        id: 5,
        computerId: 1,
        memoryPoolId: 1,
        name: 'Builder Agent',
        providerId: null,
        builtinModel: '',
        description: '',
        runtimeType: 'claude',
        order: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  })
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('MemoryManagement for a Memory Pool', () => {
  it('shows capacity, reinforce usage, statuses, maintainers, and recoverable memories', async () => {
    list.mockResolvedValue(state)
    renderAgentPage()

    expect(await screen.findByText('Prefer concise explanations')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '记忆池 Memory' })).toBeInTheDocument()
    expect(list).toHaveBeenCalledWith({ scope: 'agent', memoryPoolId: 1 })
    expect(screen.getByText('18,000 / 16,000 tokens')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '记忆容量' })).toBeInTheDocument()
    expect(screen.getAllByText('用于 2 个任务')).toHaveLength(2)
    expect(screen.getByText('用于评审时保持回答简洁')).toBeInTheDocument()
    expect(screen.getByText(/Builder Agent/)).toBeInTheDocument()
    expect(screen.getByText('用于旧实验对照')).toBeInTheDocument()
    expect(screen.getByText(/已删除 Agent/)).toBeInTheDocument()
    expect(screen.queryByText('Obsolete preference')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /已忘记（可恢复）1/ }))
    expect(screen.getByText('Obsolete preference')).toBeInTheDocument()
    expect(screen.getByText('历史强化用途')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '恢复 Memory' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '永久删除 Memory' })).toBeInTheDocument()
  })

  it('shows recent activity and source task on cards and in the edit drawer', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(7_200_090)
    list.mockResolvedValue(state)
    renderAgentPage()

    const content = await screen.findByText('Old experimental lesson')
    const card = content.closest('[class*="rounded-lg"]')
    expect(card).not.toBeNull()
    expect(within(card as HTMLElement).getByText('最近活跃 2 小时前')).toBeInTheDocument()
    expect(within(card as HTMLElement).getByText('来源 Task BeeCodeAI#1')).toBeInTheDocument()

    fireEvent.click(within(card as HTMLElement).getByRole('button', { name: '编辑' }))
    const drawer = screen.getByRole('dialog')
    expect(within(drawer).getByText('最近活跃 2 小时前')).toBeInTheDocument()
    expect(within(drawer).getByText('来源 Task BeeCodeAI#1')).toBeInTheDocument()
  })

  it('keeps an unknown Repo label when the source Task cannot be resolved', async () => {
    list.mockResolvedValue({
      ...state,
      items: state.items.map((item) =>
        item.id === 2 ? { ...item, createdTaskRepoName: null } : item,
      ),
    })
    renderAgentPage()

    const content = await screen.findByText('Old experimental lesson')
    const card = content.closest('[class*="rounded-lg"]')
    expect(card).not.toBeNull()
    expect(within(card as HTMLElement).getByText('来源 Task 未知代码库#1')).toBeInTheDocument()
  })

  it('refetches the complete list after restore', async () => {
    const restored: AgentMemoryState = {
      ...state,
      items: state.items.map((item) =>
        item.id === 3 ? { ...item, status: 'active', deletedAt: null, rank: 1 } : item,
      ),
    }
    list.mockResolvedValueOnce(state).mockResolvedValueOnce(restored)
    restore.mockResolvedValue({ affectedMemoryIds: [3] })

    renderAgentPage()
    await screen.findByText('Prefer concise explanations')
    fireEvent.click(screen.getByRole('button', { name: /已忘记（可恢复）1/ }))
    fireEvent.click(screen.getByRole('button', { name: '恢复 Memory' }))

    await waitFor(() => expect(restore).toHaveBeenCalledWith({ ids: [3] }))
    expect(await screen.findByText('Obsolete preference')).toBeInTheDocument()
    expect(list).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('button', { name: /已忘记（可恢复）1/ })).not.toBeInTheDocument()
  })

  it('adds a Human-managed memory and refetches the list', async () => {
    const added = memory({
      id: 4,
      name: 'Verify migrations before release',
      content: 'Always verify migrations',
    })
    list
      .mockResolvedValueOnce(state)
      .mockResolvedValueOnce({ ...state, items: [added, ...state.items] })
    add.mockResolvedValue({ affectedMemoryIds: [4] })

    renderAgentPage()
    await screen.findByText('Prefer concise explanations')
    fireEvent.click(screen.getByRole('button', { name: /新增/ }))
    fireEvent.change(screen.getByPlaceholderText('说明何时想起什么'), {
      target: { value: 'Verify migrations before release' },
    })
    fireEvent.change(screen.getByPlaceholderText('写下值得影响 Agent 未来行为的长期认知'), {
      target: { value: 'Always verify migrations' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(add).toHaveBeenCalledWith({
        scope: 'agent',
        memoryPoolId: 1,
        name: 'Verify migrations before release',
        contents: ['Always verify migrations'],
      }),
    )
    expect((await screen.findAllByText('Always verify migrations')).length).toBeGreaterThan(0)
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('forgets from the card and refetches the recoverable section', async () => {
    const forgottenState: AgentMemoryState = {
      ...state,
      items: state.items.map((item) =>
        item.id === 1 ? { ...item, status: 'forgotten', deletedAt: 120, rank: null } : item,
      ),
    }
    list.mockResolvedValueOnce(state).mockResolvedValueOnce(forgottenState)
    forget.mockResolvedValue({ affectedMemoryIds: [1] })

    renderAgentPage()
    const content = await screen.findByText('Prefer concise explanations')
    const card = content.closest('[class*="rounded-lg"]')
    expect(card).not.toBeNull()
    fireEvent.click(within(card as HTMLElement).getByRole('button', { name: '忘记' }))

    await waitFor(() => expect(forget).toHaveBeenCalledWith({ ids: [1] }))
    await waitFor(() =>
      expect(screen.queryByText('Prefer concise explanations')).not.toBeInTheDocument(),
    )
    expect(screen.getByRole('button', { name: /已忘记（可恢复）2/ })).toBeInTheDocument()
  })

  it('surfaces a refetch failure after a committed mutation instead of retaining stale data', async () => {
    list.mockResolvedValueOnce(state).mockRejectedValueOnce(new Error('refetch unavailable'))
    restore.mockResolvedValue({ affectedMemoryIds: [3] })

    renderAgentPage()
    await screen.findByText('Prefer concise explanations')
    fireEvent.click(screen.getByRole('button', { name: /已忘记（可恢复）1/ }))
    fireEvent.click(screen.getByRole('button', { name: '恢复 Memory' }))

    await waitFor(() => expect(toastError).toHaveBeenCalledWith('操作已提交，列表刷新失败'))
    expect(screen.getByText('操作已提交，列表刷新失败')).toBeInTheDocument()
    expect(screen.queryByText('Prefer concise explanations')).not.toBeInTheDocument()
  })

  it('collapses unusually long records while keeping the complete text accessible', async () => {
    list.mockResolvedValue({
      ...state,
      items: [memory({ content: 'long memory '.repeat(100), contentTokens: 300 })],
    })
    renderAgentPage()

    const expand = await screen.findByRole('button', { name: '展开 Memory' })
    expect(expand).toHaveTextContent('展开全文（约 300 tokens）')
    fireEvent.click(expand)
    expect(screen.getByRole('button', { name: '收起 Memory' })).toBeInTheDocument()
  })

  it('refreshes the editor to the latest content after an edit conflict', async () => {
    const latest = memory({ content: 'Prefer concise explanations v2', version: 2 })
    list
      .mockResolvedValueOnce(state)
      .mockResolvedValueOnce({ ...state, items: [latest, ...state.items.slice(1)] })
    edit.mockRejectedValueOnce(
      new SdkError('Memory 已被修改（当前 version=2）', 409, 'ObjectModified'),
    )

    renderAgentPage()
    const content = await screen.findByText('Prefer concise explanations')
    const card = content.closest('[class*="rounded-lg"]')
    expect(card).not.toBeNull()
    fireEvent.click(within(card as HTMLElement).getByRole('button', { name: '编辑' }))
    fireEvent.change(screen.getByPlaceholderText('写下值得影响 Agent 未来行为的长期认知'), {
      target: { value: 'my stale edit' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(edit).toHaveBeenCalledWith({
        id: 1,
        ifVersion: 1,
        name: 'Concise explanations improve reviews',
        content: 'my stale edit',
      }),
    )
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('Memory 已被修改（当前 version=2）'),
    )
    expect(await screen.findByDisplayValue('Prefer concise explanations v2')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('my stale edit')).not.toBeInTheDocument()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('keeps the typed input and refetches after a duplicate-name add', async () => {
    list.mockResolvedValueOnce(state).mockResolvedValueOnce(state)
    add.mockRejectedValueOnce(
      new SdkError(
        '同名 Memory 已存在（id=1），请改用 memory edit 合并到已有条目',
        409,
        'ObjectAlreadyExists',
      ),
    )

    renderAgentPage()
    await screen.findByText('Prefer concise explanations')
    fireEvent.click(screen.getByRole('button', { name: /新增/ }))
    fireEvent.change(screen.getByPlaceholderText('说明何时想起什么'), {
      target: { value: 'Dup name' },
    })
    fireEvent.change(screen.getByPlaceholderText('写下值得影响 Agent 未来行为的长期认知'), {
      target: { value: 'dup body' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        '同名 Memory 已存在（id=1），请改用 memory edit 合并到已有条目',
      ),
    )
    expect(screen.getByDisplayValue('Dup name')).toBeInTheDocument()
    expect(screen.getByDisplayValue('dup body')).toBeInTheDocument()
    expect(list).toHaveBeenCalledTimes(2)
  })
})

describe('RepoMemories', () => {
  it('reads and writes the shared Repo Memory pool', async () => {
    const repoState: AgentMemoryState = {
      effectiveContexts: { repo: { capacityTokens: 16_000, usedTokens: 6 } },
      items: [
        memory({
          scope: 'repo',
          memoryPoolId: null,
          repoId: 7,
          createdAgentId: 5,
          name: 'Use the canonical build for releases',
          content: 'Use the canonical build',
          usedTaskCount: 4,
          contentTokens: 6,
        }),
      ],
    }
    list.mockResolvedValue(repoState)
    add.mockResolvedValue({ affectedMemoryIds: [5] })
    renderRepoPage()

    expect(await screen.findByRole('heading', { name: 'Repo Memory' })).toBeInTheDocument()
    expect(list).toHaveBeenCalledWith({ scope: 'repo', repoId: 7 })
    expect(screen.getByText('贡献 Agent Builder Agent')).toBeInTheDocument()
    expect(screen.getByText('用于 4 个任务')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /新增/ }))
    fireEvent.change(screen.getByPlaceholderText('说明何时想起什么'), {
      target: { value: 'Share repository knowledge across agents' },
    })
    fireEvent.change(screen.getByPlaceholderText('写下值得影响 Agent 未来行为的长期认知'), {
      target: { value: 'Share repo knowledge' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(add).toHaveBeenCalledWith({
        scope: 'repo',
        repoId: 7,
        name: 'Share repository knowledge across agents',
        contents: ['Share repo knowledge'],
      }),
    )
  })
})
