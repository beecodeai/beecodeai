/**
 * ReposList 扁平列表测试
 *
 * 覆盖：行展示名称 + 完整地址；点行进详情；置顶排最前；搜索过滤与空态。
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRepoStore } from '@/services/repo-store'
import { ReposList } from '../../../../src/pages/repos/list'

const { listReposMock } = vi.hoisted(() => ({
  listReposMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    repo: { list: listReposMock },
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
  credentialIds: [],
  canManage: true,
  pinnedAt: null,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  ...overrides,
})

function renderList() {
  return render(
    <MemoryRouter initialEntries={['/repos']}>
      <Routes>
        <Route path="/repos" element={<ReposList />} />
        <Route path="/repos/:id" element={<div>Repo detail</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('ReposList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useRepoStore.setState({ repos: [], historicalRepos: {}, loading: false, error: null })
    listReposMock.mockResolvedValue([
      repoConfig({}),
      repoConfig({
        id: 8,
        name: 'example',
        repoType: 'local_path',
        gitUrl: null,
        localPath: '~/work/example',
      }),
    ])
  })

  it('展示完整地址并点整行进详情', async () => {
    renderList()
    expect(await screen.findByText('beecodeai')).toBeInTheDocument()
    expect(screen.getByText('github.com/beecodeai/beecodeai')).toBeInTheDocument()
    expect(screen.getByText('~/work/example')).toBeInTheDocument()

    fireEvent.click(screen.getByText('beecodeai'))
    expect(screen.getByText('Repo detail')).toBeInTheDocument()
  })

  it('置顶项排最前，搜索就地过滤，无命中给空态', async () => {
    listReposMock.mockResolvedValue([
      repoConfig({ name: 'beecodeai' }),
      repoConfig({
        id: 8,
        name: 'example',
        repoType: 'local_path',
        gitUrl: null,
        localPath: '~/work/example',
        pinnedAt: 100,
      }),
    ])
    renderList()
    const rows = await screen.findAllByRole('button', { name: /example|beecodeai/ })
    expect(rows[0]).toHaveTextContent('example')
    expect(screen.getByLabelText('已置顶')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('搜索代码库'), { target: { value: 'beecodeai' } })
    expect(screen.getByText('beecodeai')).toBeInTheDocument()
    expect(screen.queryByText('example')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('搜索代码库'), { target: { value: 'zzz' } })
    expect(screen.getByText('没有找到匹配的代码库')).toBeInTheDocument()
  })
})
