/**
 * CredentialsList 测试
 *
 * 覆盖：个人 / 团队两个 tab、当前 tab 内搜索、团队名 + N 个任务在用 + 自动标签 + 冻结 badge；
 * 超管三段展示（含已删除）；删除后列表立即移除。
 */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'

const mocks = vi.hoisted(() => {
  const list = vi.fn()
  const remove = vi.fn()
  const client = {
    credential: { list, delete: remove },
    team: { list: vi.fn().mockResolvedValue([]) },
  }
  return { list, remove, client, user: { id: 1, isSuperAdmin: false } }
})

vi.mock('@/services/agent-client', () => ({ getClient: () => mocks.client }))
vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () => ({ user: mocks.user }),
}))

import { CredentialsList } from '@/pages/credentials/list'
import { useCredentialStore } from '@/services/credential-store'

function cred(
  overrides: Partial<CredentialSummary> & { id: number; name: string },
): CredentialSummary {
  return {
    description: '',
    instructions: '',
    envConfigured: false,
    scope: 'personal',
    teamId: null,
    teamName: null,
    ownerUserId: 1,
    ownerName: null,
    taskId: null,
    taskTitle: null,
    autoMaterialize: false,
    taskCount: 0,
    canManage: false,
    canReveal: true,
    canDelete: true,
    frozen: false,
    deleted: false,
    files: [],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/credentials']}>
      <CredentialsList />
    </MemoryRouter>,
  )
}

describe('CredentialsList', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.user = { id: 1, isSuperAdmin: false }
    useCredentialStore.getState().reset()
  })

  it('默认分组：我的个人 / 临时凭证 / 团队同页，别人的个人凭证不显示', async () => {
    mocks.list.mockResolvedValue([
      cred({ id: 1, name: '个人A', taskCount: 3 }),
      cred({ id: 2, name: '别人的', ownerUserId: 2 }),
      cred({ id: 3, name: '团队B', scope: 'team', teamId: 7, teamName: 'beecodeai' }),
    ])
    renderPage()
    expect(await screen.findByText('个人A')).toBeInTheDocument()
    expect(screen.getByText('我的（个人）')).toBeInTheDocument()
    expect(screen.getByText('beecodeai')).toBeInTheDocument()
    expect(screen.getByText('团队B')).toBeInTheDocument()
    expect(screen.queryByText('别人的')).toBeNull()
    expect(screen.queryByText('3 个任务在用')).toBeNull()
  })

  it('团队分组按团队名展示；不显示任务数/自动标签，保留冻结 badge；搜索跨组过滤', async () => {
    mocks.list.mockResolvedValue([
      cred({ id: 1, name: '个人A' }),
      cred({
        id: 3,
        name: '团队B',
        scope: 'team',
        teamId: 7,
        teamName: 'beecodeai',
        taskCount: 2,
        autoMaterialize: true,
      }),
      cred({
        id: 4,
        name: '冻结C',
        scope: 'team',
        teamId: 8,
        teamName: 'old',
        frozen: true,
      }),
    ])
    renderPage()
    expect(await screen.findByText('团队B')).toBeInTheDocument()
    expect(screen.getByText('beecodeai')).toBeInTheDocument()
    expect(screen.getByText('冻结C')).toBeInTheDocument()
    expect(screen.getByText('已冻结')).toBeInTheDocument()
    expect(screen.queryByText('自动')).toBeNull()
    expect(screen.queryByText('2 个任务在用')).toBeNull()

    fireEvent.change(screen.getByPlaceholderText('搜索凭证'), { target: { value: '冻结' } })
    expect(screen.queryByText('团队B')).toBeNull()
    expect(screen.getByText('冻结C')).toBeInTheDocument()
  })

  it('超管：个人 / 团队名 / 临时凭证三组展示（含已删除）', async () => {
    mocks.user = { id: 1, isSuperAdmin: true }
    mocks.list.mockResolvedValue([
      cred({ id: 1, name: '个人A', deleted: true }),
      cred({ id: 3, name: '团队B', scope: 'team', teamId: 7, teamName: 'beecodeai' }),
      cred({ id: 4, name: '任务C', scope: 'task', taskId: 9, taskTitle: '修复' }),
    ])
    renderPage()
    expect(await screen.findByText('个人')).toBeInTheDocument()
    expect(screen.getByText('beecodeai')).toBeInTheDocument()
    expect(screen.getByText('临时凭证')).toBeInTheDocument()
    expect(screen.getByText('个人A')).toBeInTheDocument()
    expect(screen.getByText('已删除')).toBeInTheDocument()
    expect(screen.getByText('修复')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '个人' })).toBeNull()
  })

  it('删除后列表立即移除该行', async () => {
    mocks.list
      .mockResolvedValueOnce([cred({ id: 1, name: 'A' }), cred({ id: 2, name: 'B' })])
      .mockResolvedValueOnce([cred({ id: 2, name: 'B' })])
    renderPage()
    expect(await screen.findByText('A')).toBeInTheDocument()

    mocks.remove.mockResolvedValue({ deleted: true })
    await act(async () => {
      await useCredentialStore.getState().deleteCredential(1)
    })
    expect(screen.queryByText('A')).not.toBeInTheDocument()
    expect(screen.getByText('B')).toBeInTheDocument()
  })
})
