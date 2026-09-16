/**
 * CredentialCopy 测试
 *
 * 覆盖：目标代码库 bottom sheet、当前归属置灰、提交调用 credential/copy、成功后回到目标代码库凭证页。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRepoStore } from '@/services/repo-store'
import { CredentialCopy } from '../../../../src/pages/credentials/copy'

const { getMock, copyMock, listReposMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  copyMock: vi.fn(),
  listReposMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    credential: { get: getMock, copy: copyMock },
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

describe('CredentialCopy', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    const repos = [repoConfig(7, 'example'), repoConfig(8, 'example')]
    listReposMock.mockResolvedValue(repos)
    useRepoStore.setState({ repos, loading: false, error: null })
    getMock.mockResolvedValue({
      id: 1,
      name: 'sample-vendor-1',
      description: '',
      instructions: '',
      envText: '',
      repoId: 7,
      autoMaterialize: false,
      files: [],
      createdAt: 0,
      updatedAt: 0,
    })
    copyMock.mockResolvedValue({
      id: 2,
      name: 'sample-vendor-1 (副本)',
      repoId: 8,
      autoMaterialize: false,
      files: [],
      createdAt: 0,
      updatedAt: 0,
    })
  })

  it('目标代码库用 bottom sheet，当前归属置灰，提交 copy 后跳到目标代码库凭证页', async () => {
    render(
      <MemoryRouter initialEntries={['/credentials/1/copy']}>
        <Routes>
          <Route path="/credentials/:id/copy" element={<CredentialCopy />} />
          <Route path="/repos/:repoId/credentials" element={<div>Credentials page</div>} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByDisplayValue('sample-vendor-1 (副本)')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '请选择代码库' }))
    expect(screen.getByRole('button', { name: 'example 当前代码库' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'example' }))

    fireEvent.click(screen.getByRole('button', { name: '复制' }))

    await waitFor(() =>
      expect(copyMock).toHaveBeenCalledWith({
        id: 1,
        repoId: 8,
        name: 'sample-vendor-1 (副本)',
        autoMaterialize: false,
      }),
    )
    expect(await screen.findByText('Credentials page')).toBeInTheDocument()
  })
})
