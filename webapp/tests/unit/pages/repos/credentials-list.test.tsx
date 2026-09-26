/**
 * RepoCredentialList 测试
 *
 * 覆盖：代码库可用凭证（本库 + 共享进来）、自动带上开关调用、移除共享、右上角新建预填、空态、进详情。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRepoStore } from '@/services/repo-store'
import { RepoCredentialList } from '../../../../src/pages/repos/credentials/list'

const { listMock, listReposMock, setAutoMock, removeShareMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  listReposMock: vi.fn(),
  setAutoMock: vi.fn(),
  removeShareMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    credential: { list: listMock },
    repo: {
      list: listReposMock,
      setCredentialAutoMaterialize: setAutoMock,
      removeCredentialShare: removeShareMock,
    },
  }),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

const repoConfig = (id: number, name: string) => ({
  id,
  name,
  repoType: 'git' as const,
  computerId: null,
  gitUrl: 'git:x',
  branch: 'main',
  description: null,
  subdirectory: null,
  localPath: null,
  allowInitScript: false,
  initSh: null,
  workdirCacheJson: null,
  initSource: 'repo_file' as const,
  workdirCacheSource: 'repo_file' as const,
  credentialIds: [],
  canManage: true,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
})

const credential = (overrides: Record<string, unknown>) => ({
  id: 1,
  name: 'Cred',
  description: '',
  instructions: '',
  envConfigured: false,
  repoId: 7,
  ownerRepoId: 7,
  ownerRepoName: 'example',
  ownerUserId: null,
  ownerName: null,
  scope: 'repo' as const,
  autoMaterialize: false,
  canManage: true,
  frozen: false,
  files: [],
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/repos/7/credentials']}>
      <Routes>
        <Route path="/repos/:repoId/credentials" element={<RepoCredentialList />} />
        <Route path="/credentials/create" element={<div>Create page</div>} />
        <Route path="/credentials/:id/detail" element={<div>Detail page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('RepoCredentialList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    const repos = [repoConfig(7, 'example'), repoConfig(8, 'example')]
    listReposMock.mockResolvedValue(repos)
    useRepoStore.setState({ repos, loading: false, error: null })
    setAutoMock.mockResolvedValue({ repoId: 7, credentialId: 1, enabled: true })
    removeShareMock.mockResolvedValue({ repoId: 7, credentialId: 2, removed: true })
  })

  it('列出本库与共享进来的凭证，并标明来源', async () => {
    listMock.mockResolvedValue([
      credential({ id: 1, name: 'sample-vendor-1', ownerRepoId: 7, shared: false }),
      credential({
        id: 2,
        name: 'example-token',
        ownerRepoId: 8,
        ownerRepoName: 'example',
        shared: true,
      }),
    ])

    renderPage()

    expect(await screen.findByText('sample-vendor-1')).toBeInTheDocument()
    expect(screen.getByText('example-token')).toBeInTheDocument()
    expect(screen.getByText('本库')).toBeInTheDocument()
    expect(screen.getByText('来自 example')).toBeInTheDocument()
    expect(listMock).toHaveBeenCalledWith({ repoId: 7 })
  })

  it('自动带上开关直接调用 repo/setCredentialAutoMaterialize', async () => {
    listMock.mockResolvedValue([credential({ id: 1, name: 'sample-vendor-1' })])

    renderPage()

    fireEvent.click(await screen.findByRole('switch'))
    await waitFor(() =>
      expect(setAutoMock).toHaveBeenCalledWith({ repoId: 7, credentialId: 1, enabled: true }),
    )
  })

  it('共享进来的凭证可移除', async () => {
    listMock.mockResolvedValue([
      credential({ id: 2, name: 'example-token', ownerRepoId: 8, shared: true }),
    ])

    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: '移除共享' }))
    await waitFor(() =>
      expect(removeShareMock).toHaveBeenCalledWith({ repoId: 7, credentialId: 2 }),
    )
  })

  it('右上角新建预填该代码库', async () => {
    listMock.mockResolvedValue([])
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: '创建凭证' }))
    expect(screen.getByText('Create page')).toBeInTheDocument()
  })

  it('空态显示新建入口', async () => {
    listMock.mockResolvedValue([])
    renderPage()

    expect(await screen.findByText('该代码库还没有可用凭证')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '新建凭证' })).toBeInTheDocument()
  })

  it('点凭证行进入详情页', async () => {
    listMock.mockResolvedValue([credential({ id: 3, name: 'sample-vendor-1' })])
    renderPage()

    fireEvent.click(await screen.findByText('sample-vendor-1'))
    expect(screen.getByText('Detail page')).toBeInTheDocument()
  })
})
