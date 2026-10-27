import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskFormPage } from '@/pages/tasks/form-page.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useTeamStore } from '@/services/team-store.js'

const listMocks = vi.hoisted(() => ({
  repo: vi.fn(),
  team: vi.fn(),
  agent: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    repo: { list: listMocks.repo },
    team: { list: listMocks.team },
    agent: { list: listMocks.agent },
  }),
}))

vi.mock('@/components/tasks/task-message-editor.js', () => ({
  TaskMessageEditor: () => <div />,
}))

const repo = {
  id: 1,
  teamId: 1,
  teamName: '团队一',
  name: '库一',
  repoType: 'builtin_gitea',
  computerId: null,
  gitUrl: 'http://gitea.test/o/r.git',
  branch: 'main',
  description: null,
  subdirectory: null,
  localPath: null,
  allowInitScript: false,
  initSh: null,
  workdirCacheJson: null,
  initSource: 'repo_file',
  workdirCacheSource: 'repo_file',
  canManage: false,
  canGovern: false,
  pinnedAt: null,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
}
const team = {
  id: 1,
  name: '团队一',
  description: null,
  ownerUserId: 1,
  repoCount: 1,
  openTaskCount: 0,
  canGovern: false,
  createdAt: 0,
  updatedAt: 0,
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/home/tasks/create']}>
      <Routes>
        <Route path="/home/tasks/create" element={<TaskFormPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('TaskFormPage 冷启动', () => {
  beforeEach(() => {
    useRepoStore.setState({ repos: [], loading: false, loaded: false, error: null })
    useTeamStore.setState({ teams: [], loading: false, loaded: false, error: null })
  })

  it('首屏数据没到时显示加载态，数据到位后才渲染表单', async () => {
    let resolveRepos: (value: unknown) => void = () => undefined
    let resolveTeams: (value: unknown) => void = () => undefined
    listMocks.agent.mockResolvedValue([])
    listMocks.repo.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRepos = resolve
        }),
    )
    listMocks.team.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTeams = resolve
        }),
    )

    renderPage()
    expect(screen.getByText('加载中…')).toBeInTheDocument()
    expect(screen.queryByPlaceholderText('输入任务标题...')).toBeNull()

    await act(async () => {
      resolveTeams({ items: [team] })
      resolveRepos([repo])
    })
    await waitFor(() => expect(screen.getByPlaceholderText('输入任务标题...')).toBeInTheDocument())
  })
})
