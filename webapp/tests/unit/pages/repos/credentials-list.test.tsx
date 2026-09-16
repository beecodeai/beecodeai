/**
 * RepoCredentialList 测试
 *
 * 覆盖：只列归属当前代码库的凭证、开关调用 credential/update、右上角新建跳转、空态。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRepoStore } from '@/services/repo-store'
import { RepoCredentialList } from '../../../../src/pages/repos/credentials/list'

const { listMock, updateMock, listReposMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  updateMock: vi.fn(),
  listReposMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    credential: { list: listMock, update: updateMock },
    repo: { list: listReposMock },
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
  autoMaterialize: false,
  files: [],
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

function renderPage(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/repos/:repoId/credentials" element={<RepoCredentialList />} />
        <Route path="/repos/:repoId/credentials/create" element={<div>Create page</div>} />
        <Route path="/credentials/:id/edit" element={<div>Edit page</div>} />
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
  })

  it('只显示归属当前代码库的凭证', async () => {
    listMock.mockResolvedValue([
      credential({ id: 1, name: 'sample-vendor-1', repoId: 7 }),
      credential({ id: 2, name: 'example-token', repoId: 8 }),
    ])

    renderPage('/repos/7/credentials')

    expect(await screen.findByText('sample-vendor-1')).toBeInTheDocument()
    expect(screen.getByText('代码库：example')).toBeInTheDocument()
    expect(screen.queryByText('example-token')).not.toBeInTheDocument()
  })

  it('切换「任务启动时自动带上」调用 credential/update', async () => {
    listMock.mockResolvedValue([credential({ id: 1, name: 'sample-vendor-1', repoId: 7 })])
    updateMock.mockResolvedValue(credential({ id: 1, name: 'sample-vendor-1', repoId: 7 }))

    renderPage('/repos/7/credentials')

    const toggle = await screen.findByRole('switch', { name: '任务启动时自动带上 sample-vendor-1' })
    fireEvent.click(toggle)

    await waitFor(() => expect(updateMock).toHaveBeenCalledWith({ id: 1, autoMaterialize: true }))
  })

  it('右上角新建跳转到该代码库的新建页', async () => {
    listMock.mockResolvedValue([])
    renderPage('/repos/7/credentials')

    fireEvent.click(await screen.findByRole('button', { name: '创建凭证' }))
    expect(screen.getByText('Create page')).toBeInTheDocument()
  })

  it('空态显示新建入口', async () => {
    listMock.mockResolvedValue([])
    renderPage('/repos/7/credentials')

    expect(await screen.findByText('该代码库还没有凭证')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '新建凭证' })).toBeInTheDocument()
  })

  it('点凭证行进入编辑页', async () => {
    listMock.mockResolvedValue([credential({ id: 3, name: 'sample-vendor-1', repoId: 7 })])
    renderPage('/repos/7/credentials')

    fireEvent.click(await screen.findByText('sample-vendor-1'))
    expect(screen.getByText('Edit page')).toBeInTheDocument()
  })
})
