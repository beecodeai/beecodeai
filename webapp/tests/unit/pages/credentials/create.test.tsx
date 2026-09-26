/**
 * CredentialForm 保存逻辑测试
 *
 * 覆盖：编辑页一次 credential/save（内容 + 可选归属/共享），未改动时保存禁用；
 * 创建页归属 Tab + 代码库选择。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRepoStore } from '@/services/repo-store'
import { CredentialForm } from '../../../../src/pages/credentials/create'

const { saveMock, getMock, listMock, createMock, listReposMock } = vi.hoisted(() => ({
  saveMock: vi.fn(),
  getMock: vi.fn(),
  listMock: vi.fn(),
  createMock: vi.fn(),
  listReposMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    credential: {
      list: listMock,
      get: getMock,
      create: createMock,
      save: saveMock,
      delete: vi.fn(),
    },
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
  canManage: true,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
})

const repos = [repoConfig(7, 'Repo 7'), repoConfig(8, 'Repo 8')]

const detail = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  name: '凭证',
  description: '旧描述',
  instructions: '旧说明',
  envText: 'K=V',
  scope: 'repo' as const,
  repoId: 7,
  ownerRepoId: 7,
  ownerRepoName: 'Repo 7',
  ownerUserId: null,
  ownerName: null,
  autoMaterialize: false,
  canManage: true,
  frozen: false,
  access: [{ repoId: 7, repoName: 'Repo 7', autoMaterialize: false, isResponsible: true }],
  files: [],
  createdAt: 0,
  updatedAt: 100,
  ...overrides,
})

function renderAt(path: string, routePath: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={routePath} element={<CredentialForm />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('CredentialForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listMock.mockResolvedValue([])
    listReposMock.mockResolvedValue(repos)
    useRepoStore.setState({ repos, loading: false, error: null })
  })

  it('编辑页无改动时保存禁用；改动后一次 save 提交内容', async () => {
    getMock.mockResolvedValue(detail())
    saveMock.mockResolvedValue(detail({ description: '改后' }))

    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')

    const saveButton = screen.getByRole('button', { name: '保存' })
    expect(saveButton).toBeDisabled()

    fireEvent.change(screen.getByPlaceholderText('可选'), { target: { value: '改后' } })
    await waitFor(() => expect(saveButton).toBeEnabled())
    fireEvent.click(saveButton)

    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    const params = saveMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.id).toBe(1)
    expect(params.description).toBe('改后')
    expect(params.expectedUpdatedAt).toBe(100)
    // 归属与共享未改动 → 不提交
    expect(params.ownerRepoId).toBeUndefined()
    expect(params.accessRepoIds).toBeUndefined()
  })

  it('更换归属只在本地暂存，保存时随 save 一起提交 ownerRepoId', async () => {
    getMock.mockResolvedValue(detail())
    saveMock.mockResolvedValue(detail({ ownerRepoId: 8, ownerRepoName: 'Repo 8' }))

    renderAt('/credentials/1/detail', '/credentials/:id/detail')
    await screen.findByDisplayValue('旧描述')

    fireEvent.click(screen.getByRole('button', { name: '更换归属' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Repo 8' }))
    // 还没有任何请求发出
    expect(saveMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    const params = saveMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.ownerRepoId).toBe(8)
    // 原负责库降级为共享，因此共享集合含 repo 7
    expect(params.accessRepoIds).toEqual(expect.arrayContaining([7]))
  })

  it('创建页预填代码库并以该 repoId 提交', async () => {
    createMock.mockResolvedValue(detail({ id: 9, name: '新凭证' }))

    renderAt('/credentials/create?repoId=7', '/credentials/create')

    fireEvent.change(screen.getByPlaceholderText('例如 阿里云 OSS'), {
      target: { value: '新凭证' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(createMock).toHaveBeenCalled())
    const params = createMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.repoId).toBe(7)
    expect(params.name).toBe('新凭证')
  })

  it('创建页切到「仅自己」时不提交 repoId（个人凭证）', async () => {
    createMock.mockResolvedValue(detail({ id: 10, name: '个人' }))

    renderAt('/credentials/create', '/credentials/create')

    fireEvent.click(screen.getByRole('button', { name: '仅自己' }))
    fireEvent.change(screen.getByPlaceholderText('例如 阿里云 OSS'), {
      target: { value: '个人' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(createMock).toHaveBeenCalled())
    const params = createMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.repoId).toBeUndefined()
    expect(params.name).toBe('个人')
  })
})
