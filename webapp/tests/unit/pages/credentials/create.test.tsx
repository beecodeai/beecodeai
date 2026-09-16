/**
 * CredentialForm 保存逻辑测试
 *
 * 覆盖：编辑模式统一保存时清空的 description/instructions 以空字符串提交（而非 undefined）；
 * 归属代码库用 bottom sheet 选择，选中后以该 repoId 提交。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRepoStore } from '@/services/repo-store'
import { CredentialForm } from '../../../../src/pages/credentials/create'

const { updateMock, getMock, listMock, createMock, listReposMock } = vi.hoisted(() => ({
  updateMock: vi.fn(),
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
      update: updateMock,
      delete: vi.fn(),
      copy: vi.fn(),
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
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
})

const repos = [repoConfig(7, 'Repo 7'), repoConfig(8, 'Repo 8')]

describe('CredentialForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listMock.mockResolvedValue([])
    listReposMock.mockResolvedValue(repos)
    useRepoStore.setState({ repos, loading: false, error: null })
  })

  it('清空 description/instructions 后以空字符串提交（而非 undefined）', async () => {
    getMock.mockResolvedValue({
      id: 1,
      name: '凭证',
      description: '旧描述',
      instructions: '旧说明',
      envText: 'K=V',
      repoId: 7,
      autoMaterialize: false,
      files: [],
      createdAt: 0,
      updatedAt: 0,
    })
    updateMock.mockResolvedValue({
      id: 1,
      name: '凭证',
      repoId: 7,
      autoMaterialize: false,
      files: [],
      createdAt: 0,
      updatedAt: 0,
    })

    render(
      <MemoryRouter initialEntries={['/credentials/1/edit']}>
        <Routes>
          <Route path="/credentials/:id/edit" element={<CredentialForm />} />
        </Routes>
      </MemoryRouter>,
    )

    // 等待编辑数据加载
    await screen.findByDisplayValue('旧描述')

    // 清空描述与访问说明
    fireEvent.change(screen.getByPlaceholderText('简短描述'), { target: { value: '' } })
    fireEvent.change(screen.getByPlaceholderText('此系统的访问方式，如网址、账号、使用方法'), {
      target: { value: '' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateMock).toHaveBeenCalled())
    const params = updateMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.description).toBe('')
    expect(params.instructions).toBe('')
    expect(params.name).toBe('凭证')
    expect(params.repoId).toBe(7)
  })

  it('编辑时未修改的字段按加载值原样提交', async () => {
    getMock.mockResolvedValue({
      id: 1,
      name: '凭证',
      description: '描述',
      instructions: '说明',
      envText: 'K=V',
      repoId: 7,
      autoMaterialize: false,
      files: [],
      createdAt: 0,
      updatedAt: 0,
    })
    updateMock.mockResolvedValue({})

    render(
      <MemoryRouter initialEntries={['/credentials/1/edit']}>
        <Routes>
          <Route path="/credentials/:id/edit" element={<CredentialForm />} />
        </Routes>
      </MemoryRouter>,
    )

    await screen.findByDisplayValue('描述')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateMock).toHaveBeenCalled())
    const params = updateMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.description).toBe('描述')
    expect(params.instructions).toBe('说明')
  })

  it('创建页归属代码库用 bottom sheet 选择，选中后以该 repoId 提交', async () => {
    createMock.mockResolvedValue({
      id: 9,
      name: '新凭证',
      repoId: 8,
      autoMaterialize: false,
      files: [],
      createdAt: 0,
      updatedAt: 0,
    })

    render(
      <MemoryRouter initialEntries={['/repos/7/credentials/create']}>
        <Routes>
          <Route path="/repos/:repoId/credentials/create" element={<CredentialForm />} />
        </Routes>
      </MemoryRouter>,
    )

    // 路由归属预填为 Repo 7
    const ownerButton = await screen.findByRole('button', { name: 'Repo 7' })
    fireEvent.click(ownerButton)

    // bottom sheet 里选择 Repo 8
    fireEvent.click(await screen.findByRole('button', { name: 'Repo 8' }))

    fireEvent.change(screen.getByPlaceholderText('GitHub Issues'), {
      target: { value: '新凭证' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(createMock).toHaveBeenCalled())
    const params = createMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.repoId).toBe(8)
    expect(params.name).toBe('新凭证')
  })
})
