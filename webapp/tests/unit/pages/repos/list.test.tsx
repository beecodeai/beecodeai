/**
 * ReposList 卡片测试
 *
 * 覆盖：卡片展示代码库类型/地址/凭证摘要，凭证入口与编辑入口跳转正确。
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ReposList } from '../../../../src/pages/repos/list'

const { listReposMock, listCredentialsMock } = vi.hoisted(() => ({
  listReposMock: vi.fn(),
  listCredentialsMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    repo: { list: listReposMock },
    credential: { list: listCredentialsMock },
  }),
}))

const repoConfig = (overrides: Record<string, unknown>) => ({
  id: 7,
  name: 'beecodeai',
  repoType: 'git',
  computerId: null,
  gitUrl: 'git@github.com:beecodeai/beecodeai.git',
  branch: 'main',
  description: null,
  subdirectory: null,
  localPath: null,
  allowInitScript: false,
  initSource: 'repo_file',
  workdirCacheSource: 'repo_file',
  credentialIds: [40],
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  ...overrides,
})

describe('ReposList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listReposMock.mockResolvedValue([
      repoConfig({}),
      repoConfig({
        id: 8,
        name: 'example',
        repoType: 'local_path',
        localPath: '~/work/example',
        credentialIds: [],
      }),
    ])
    listCredentialsMock.mockResolvedValue([
      { id: 40, name: 'a', repoId: 7 },
      { id: 41, name: 'b', repoId: 7 },
      { id: 42, name: 'c', repoId: 8 },
    ])
  })

  it('展示凭证摘要，并提供编辑与凭证入口', async () => {
    render(
      <MemoryRouter initialEntries={['/repos']}>
        <Routes>
          <Route path="/repos" element={<ReposList />} />
          <Route path="/repos/:id" element={<div>Repo detail</div>} />
          <Route path="/repos/:repoId/credentials" element={<div>Repo credentials</div>} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('beecodeai')).toBeInTheDocument()
    expect(screen.getByText('git@github.com:beecodeai/beecodeai.git')).toBeInTheDocument()
    expect(screen.getByText('凭证 2 个 · 1 个自动带上')).toBeInTheDocument()
    expect(screen.getByText('凭证 1 个')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '管理凭证 beecodeai' }))
    expect(screen.getByText('Repo credentials')).toBeInTheDocument()
  })

  it('卡片上的编辑入口进入代码库详情', async () => {
    render(
      <MemoryRouter initialEntries={['/repos']}>
        <Routes>
          <Route path="/repos" element={<ReposList />} />
          <Route path="/repos/:id" element={<div>Repo detail</div>} />
          <Route path="/repos/:repoId/credentials" element={<div>Repo credentials</div>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '编辑代码库 beecodeai' }))
    expect(screen.getByText('Repo detail')).toBeInTheDocument()
  })
})
