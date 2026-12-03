/**
 * CredentialsList 测试
 *
 * 覆盖：个人 / 临时凭证 / 团队三组展示、临时凭证在末尾且默认折叠、搜索跨组过滤、
 * 搜索命中折叠中的临时凭证时展开、冻结 badge；超管同样三段（不再有已删除行/徽标）；删除后列表立即移除。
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
    frozen: false,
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

  it('超管：个人 / 团队名 / 临时凭证三组展示，不出现已删除行或徽标', async () => {
    mocks.user = { id: 1, isSuperAdmin: true }
    mocks.list.mockResolvedValue([
      cred({ id: 1, name: '个人A' }),
      cred({ id: 3, name: '团队B', scope: 'team', teamId: 7, teamName: 'beecodeai' }),
      cred({ id: 4, name: '任务C', scope: 'task', taskId: 9, taskTitle: '修复' }),
    ])
    renderPage()
    expect(await screen.findByText('个人')).toBeInTheDocument()
    expect(screen.getByText('beecodeai')).toBeInTheDocument()
    expect(screen.getByText('个人A')).toBeInTheDocument()
    expect(screen.queryByText('已删除')).toBeNull()
    expect(screen.queryByRole('button', { name: '个人' })).toBeNull()

    // 临时凭证排在所有团队之后，默认折叠
    const headers = screen
      .getAllByRole('button')
      .filter((element) => element.hasAttribute('aria-expanded'))
    expect(headers[0]).toHaveTextContent('个人')
    expect(headers[1]).toHaveTextContent('beecodeai')
    const temp = headers.at(-1) as HTMLElement
    expect(temp).toHaveTextContent('临时凭证')
    expect(temp).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('任务C')).toBeNull()

    fireEvent.click(temp)
    expect(temp).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('任务C')).toBeInTheDocument()
    expect(screen.getByText('修复')).toBeInTheDocument()
  })

  it('搜索命中折叠中的临时凭证时强制展开，清空后恢复折叠', async () => {
    mocks.list.mockResolvedValue([
      cred({ id: 1, name: '个人A' }),
      cred({ id: 4, name: '任务C', scope: 'task', taskId: 9, taskTitle: '修复' }),
    ])
    renderPage()
    expect(await screen.findByText('个人A')).toBeInTheDocument()
    expect(screen.queryByText('任务C')).toBeNull()

    fireEvent.change(screen.getByPlaceholderText('搜索凭证'), { target: { value: '任务C' } })
    expect(screen.getByText('任务C')).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('搜索凭证'), { target: { value: '' } })
    expect(screen.queryByText('任务C')).toBeNull()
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

  it('刷新中保留已加载的列表，不整屏闪加载态', async () => {
    mocks.list.mockResolvedValue([cred({ id: 1, name: '个人A' })])
    renderPage()
    await screen.findByText('个人A')

    act(() => {
      useCredentialStore.setState({ loading: true })
    })
    expect(screen.getByText('个人A')).toBeInTheDocument()

    act(() => {
      useCredentialStore.setState({ loading: false })
    })
  })

  it('刷新失败时保留已加载的列表，并在顶部提示错误', async () => {
    mocks.list.mockResolvedValue([cred({ id: 1, name: '个人A' })])
    renderPage()
    await screen.findByText('个人A')

    act(() => {
      useCredentialStore.setState({ error: '网络连接失败，请检查网络后重试' })
    })
    expect(screen.getByText('个人A')).toBeInTheDocument()
    expect(screen.getByText('网络连接失败，请检查网络后重试')).toBeInTheDocument()
  })

  it('首屏加载失败仍然显示整屏错误和重试', async () => {
    mocks.list.mockRejectedValue(new Error('boom'))
    renderPage()
    expect(await screen.findByRole('button', { name: '重试' })).toBeInTheDocument()
  })

  it('首屏失败后点重试显示加载态，成功后渲染列表', async () => {
    mocks.list.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    const retry = await screen.findByRole('button', { name: '重试' })

    let resolve: (value: unknown) => void = () => undefined
    mocks.list.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r
        }),
    )
    fireEvent.click(retry)

    expect(screen.queryByText('还没有凭证')).toBeNull()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
    expect(document.querySelector('.animate-spin')).not.toBeNull()

    await act(async () => {
      resolve([cred({ id: 1, name: '个人A' })])
    })
    expect(await screen.findByText('个人A')).toBeInTheDocument()
  })
})
