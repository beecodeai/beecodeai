/**
 * CredentialForm 保存逻辑测试
 *
 * 覆盖：详情模式统一保存时清空的 description/instructions 以空字符串提交（而非 undefined）；
 * 归属不在 update 中提交；创建页归属 Tab + 代码库选择以 repoId 提交。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRepoStore } from '@/services/repo-store'
import { CredentialForm } from '../../../../src/pages/credentials/create'

const { updateMock, getMock, listMock, createMock, listReposMock, changeOwnerMock } = vi.hoisted(
  () => ({
    updateMock: vi.fn(),
    getMock: vi.fn(),
    listMock: vi.fn(),
    createMock: vi.fn(),
    listReposMock: vi.fn(),
    changeOwnerMock: vi.fn(),
  }),
)

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    credential: {
      list: listMock,
      get: getMock,
      create: createMock,
      update: updateMock,
      delete: vi.fn(),
      changeOwner: changeOwnerMock,
      updateAccess: vi.fn(),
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
  access: [],
  files: [],
  createdAt: 0,
  updatedAt: 0,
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

  it('详情模式清空 description/instructions 后以空字符串提交，且不提交归属', async () => {
    getMock.mockResolvedValue(detail())
    updateMock.mockResolvedValue(detail())

    renderAt('/credentials/1/detail', '/credentials/:id/detail')

    await screen.findByDisplayValue('旧描述')
    fireEvent.change(screen.getByPlaceholderText('可选'), { target: { value: '' } })
    fireEvent.change(screen.getByPlaceholderText('告诉智能体如何访问和使用'), {
      target: { value: '' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateMock).toHaveBeenCalled())
    const params = updateMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.description).toBe('')
    expect(params.instructions).toBe('')
    expect(params.name).toBe('凭证')
    expect(params.repoId).toBeUndefined()
  })

  it('详情模式未修改的字段按加载值原样提交', async () => {
    getMock.mockResolvedValue(detail({ description: '描述', instructions: '说明' }))
    updateMock.mockResolvedValue(detail())

    renderAt('/credentials/1/detail', '/credentials/:id/detail')

    await screen.findByDisplayValue('描述')
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateMock).toHaveBeenCalled())
    const params = updateMock.mock.calls[0][0] as Record<string, unknown>
    expect(params.description).toBe('描述')
    expect(params.instructions).toBe('说明')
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
