/**
 * ReposList 列表测试
 *
 * 覆盖：行展示名称 + 完整地址；点行进详情；置顶排最前；搜索过滤与空态；
 * 按团队分组折叠（数量、点击、搜索时强制展开、清空后恢复折叠）。
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'
import { ReposList } from '../../../../src/pages/repos/list'

const { listReposMock, listTeamsMock } = vi.hoisted(() => ({
  listReposMock: vi.fn(),
  listTeamsMock: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    repo: { list: listReposMock },
    team: { list: listTeamsMock },
  }),
}))

const teamRow = (id: number, name: string) => ({
  id,
  name,
  description: null,
  ownerUserId: 1,
  repoCount: 1,
  openTaskCount: 0,
  createdAt: 1,
  updatedAt: 1,
})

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
    useRepoStore.setState({ repos: [], loading: false, error: null })
    useTeamStore.setState({ teams: [], loaded: false, error: null })
    listTeamsMock.mockResolvedValue({ items: [] })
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
  it('按团队分组：标题显示条目数，点标题折叠与展开', async () => {
    listTeamsMock.mockResolvedValue({
      items: [teamRow(7, '前端团队'), teamRow(8, '数据平台')],
    })
    listReposMock.mockResolvedValue([
      repoConfig({ id: 1, name: 'alpha', teamId: 7 }),
      repoConfig({ id: 2, name: 'beta', teamId: 7 }),
      repoConfig({ id: 3, name: 'gamma', teamId: 8 }),
    ])
    renderList()
    expect(await screen.findByText('alpha')).toBeInTheDocument()

    const header = screen.getByRole('button', { name: /^前端团队/ })
    expect(header).toHaveAttribute('aria-expanded', 'true')
    expect(header).toHaveTextContent('2')

    fireEvent.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('alpha')).toBeNull()
    expect(screen.getByText('gamma')).toBeInTheDocument()

    fireEvent.click(header)
    expect(screen.getByText('alpha')).toBeInTheDocument()
  })

  it('搜索命中折叠中的分组时强制展开，清空后恢复折叠', async () => {
    listTeamsMock.mockResolvedValue({
      items: [teamRow(7, '前端团队'), teamRow(8, '数据平台')],
    })
    listReposMock.mockResolvedValue([
      repoConfig({ id: 1, name: 'alpha', teamId: 7 }),
      repoConfig({ id: 3, name: 'gamma', teamId: 8 }),
    ])
    renderList()
    expect(await screen.findByText('alpha')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^前端团队/ }))
    expect(screen.queryByText('alpha')).toBeNull()

    fireEvent.change(screen.getByPlaceholderText('搜索代码库'), { target: { value: 'alpha' } })
    expect(screen.getByText('alpha')).toBeInTheDocument()
    // 搜索时标题行是静态文字，不可再点
    expect(screen.queryByRole('button', { name: /^前端团队/ })).toBeNull()

    fireEvent.change(screen.getByPlaceholderText('搜索代码库'), { target: { value: '' } })
    expect(screen.queryByText('alpha')).toBeNull()
    expect(screen.getByRole('button', { name: /^前端团队/ })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
  })
})
