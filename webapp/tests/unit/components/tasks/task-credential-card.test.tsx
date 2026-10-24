import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskCredentialCard } from '@/components/tasks/task-credential-card.js'

const mocks = vi.hoisted(() => ({
  getCredentials: vi.fn(),
  authorizeCredential: vi.fn(),
  revokeCredential: vi.fn(),
  usage: vi.fn(),
  deleteCredential: vi.fn(),
  refreshCredentials: vi.fn(),
}))

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    task: {
      getCredentials: mocks.getCredentials,
      authorizeCredential: mocks.authorizeCredential,
      revokeCredential: mocks.revokeCredential,
    },
    credential: { usage: mocks.usage },
  }),
}))
vi.mock('@/services/credential-store.js', () => ({
  useCredentialStore: {
    getState: () => ({
      deleteCredential: mocks.deleteCredential,
      refreshCredentials: mocks.refreshCredentials,
    }),
  },
}))
vi.mock('@/components/tasks/use-credential-candidates.js', () => ({
  useCredentialCandidates: () => ({ items: [], autoIds: [], loaded: true }),
}))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))

const ITEMS = [
  {
    id: 1,
    name: '部署上传凭证',
    source: 'personal',
    teamName: null,
    available: true,
    availableReason: null,
  },
  {
    id: 2,
    name: 'v6 发布密钥',
    source: 'team',
    teamName: 'beecodeai',
    available: true,
    availableReason: null,
  },
  {
    id: 3,
    name: 'LLM API Key',
    source: 'auto',
    teamName: 'beecodeai',
    available: true,
    availableReason: null,
  },
  {
    id: 4,
    name: '旧密钥',
    source: 'team',
    teamName: 'old',
    available: false,
    availableReason: 'team_deleted',
  },
  {
    id: 5,
    name: '临时令牌',
    source: 'task',
    teamName: null,
    available: false,
    availableReason: 'credential_deleted',
  },
  {
    id: 6,
    name: '临时可用',
    source: 'task',
    teamName: null,
    available: true,
    availableReason: null,
  },
]

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getCredentials.mockResolvedValue({ items: ITEMS })
  mocks.usage.mockResolvedValue({ items: [] })
})

function renderCard(props: Partial<{ closed: boolean; canEdit: boolean }> = {}) {
  return render(
    <MemoryRouter>
      <TaskCredentialCard taskId={1} closed={false} canEdit={true} {...props} />
    </MemoryRouter>,
  )
}

describe('TaskCredentialCard', () => {
  it('渲染名称、来源徽标、不可用原因与已删除标记', async () => {
    renderCard()
    expect(await screen.findByText('部署上传凭证')).toBeTruthy()
    expect(screen.getByText('个人')).toBeTruthy()
    expect(screen.getByText('beecodeai')).toBeTruthy()
    expect(screen.getByText('beecodeai · 自动')).toBeTruthy()
    expect(screen.getByText('任务临时')).toBeTruthy()
    expect(screen.getByText('团队已删除')).toBeTruthy()
    expect(screen.getByText('已删除')).toBeTruthy()
    expect(screen.getAllByText('移除')).toHaveLength(4)
    expect(screen.getAllByText('删除')).toHaveLength(2)
  })

  it('可编辑时显示「＋ 授权凭证」；关闭态与无权限态只读', async () => {
    const view = renderCard()
    await screen.findByText('部署上传凭证')
    expect(screen.getByText('＋ 授权凭证')).toBeInTheDocument()
    view.unmount()

    const closed = renderCard({ closed: true })
    await screen.findByText('部署上传凭证')
    expect(screen.queryByText('＋ 授权凭证')).toBeNull()
    expect(screen.queryAllByText('移除')).toHaveLength(0)
    expect(screen.getByText('任务已关闭，任务凭证只读。')).toBeInTheDocument()
    closed.unmount()

    renderCard({ canEdit: false })
    await screen.findByText('部署上传凭证')
    expect(screen.queryByText('＋ 授权凭证')).toBeNull()
    expect(screen.getByText('你没有管理任务凭证的权限。')).toBeInTheDocument()
  })

  it('移除个人/团队凭证走 task/revokeCredential，删除任务临时凭证走 credential/delete', async () => {
    mocks.revokeCredential.mockResolvedValue({ taskId: 1, credentialId: 1, revoked: true })
    mocks.deleteCredential.mockResolvedValue(undefined)
    renderCard()
    await screen.findByText('部署上传凭证')

    fireEvent.click(screen.getAllByText('移除')[0] as HTMLElement)
    await waitFor(() =>
      expect(mocks.revokeCredential).toHaveBeenCalledWith({ taskId: 1, credentialId: 1 }),
    )
    expect(mocks.refreshCredentials).toHaveBeenCalled()

    fireEvent.click(screen.getAllByText('删除')[0] as HTMLElement)
    await waitFor(() => expect(mocks.deleteCredential).toHaveBeenCalledWith(5))
  })

  it('加载中不给添加，加载失败可重试', async () => {
    let resolveLoad!: (value: { items: typeof ITEMS }) => void
    mocks.getCredentials.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLoad = resolve
      }),
    )
    const view = renderCard()
    expect(screen.getByText('凭证加载中…')).toBeInTheDocument()
    expect(screen.queryByText('＋ 授权凭证')).toBeNull()
    resolveLoad({ items: ITEMS })
    await screen.findByText('部署上传凭证')
    view.unmount()

    mocks.getCredentials.mockRejectedValueOnce(new Error('boom'))
    renderCard()
    expect(await screen.findByText('凭证加载失败')).toBeInTheDocument()
    expect(screen.queryByText('＋ 授权凭证')).toBeNull()

    mocks.getCredentials.mockResolvedValue({ items: ITEMS })
    fireEvent.click(screen.getByText('重试'))
    await screen.findByText('部署上传凭证')
    await waitFor(() => expect(screen.getByText('＋ 授权凭证')).toBeTruthy())
  })

  it('空态显示「暂无生效凭证」', async () => {
    mocks.getCredentials.mockResolvedValue({ items: [] })
    renderCard()
    expect(await screen.findByText('暂无生效凭证')).toBeInTheDocument()
    expect(screen.getByText('暂无使用记录')).toBeInTheDocument()
  })
})
