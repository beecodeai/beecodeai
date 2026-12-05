import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-media-query', () => ({ useIsDesktop: () => false }))
vi.mock('@/components/ui/modal', () => ({
  Modal: ({ children, open }: { children?: React.ReactNode; open?: boolean }) =>
    open ? <div>{children}</div> : null,
}))
vi.mock('@/components/tasks/task-message-editor', () => ({
  TaskMessageEditor: () => <div data-testid="editor" />,
}))
vi.mock('@/components/tasks/repeat-sheet', () => ({ RepeatSheet: () => null }))
vi.mock('@/components/tasks/task-agent-sheet', () => ({ TaskAgentSheet: () => null }))

// 选库回环会让创建层不停重渲染（实测未修的代码会直接挂死，跑不到超时）。
// 这里给渲染加个上限：超过就抛错，让回归用例「失败得快、失败得清楚」，而不是把 CI 拖死。
const RENDER_LIMIT = 200
let renders = 0
vi.mock('@/components/repo-picker', () => ({
  RepoPicker: () => {
    renders += 1
    if (renders > RENDER_LIMIT) {
      throw new Error(`创建层渲染超过 ${RENDER_LIMIT} 次：repoId 在「别队的库 ↔ null」之间震荡`)
    }
    return null
  },
}))

import { CreateTaskDialog } from '@/components/tasks/create-task-dialog'
import { useAgentStore } from '@/services/agent-store'
import { useCreateTaskStore } from '@/services/create-task-store'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

const team = (id: number) => ({
  id,
  name: 'T' + id,
  description: null,
  ownerUserId: 1,
  repoCount: 0,
  openTaskCount: 0,
  createdAt: 0,
  updatedAt: 0,
})

const repo = (id: number, teamId: number) => ({
  id,
  teamId,
  teamName: 'T' + teamId,
  name: 'R' + id,
  repoType: 'git',
  computerId: null,
  gitUrl: 'https://example.com/a/b.git',
  branch: 'main',
  description: null,
  subdirectory: null,
  localPath: null,
  allowInitScript: false,
  initSh: null,
  workdirCacheJson: null,
  initSource: 'database',
  workdirCacheSource: 'database',
  pinnedAt: null,
  archivedAt: null,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
})

/** 造出「当前团队没有可选库，其它团队有库」这个现场。 */
function setup(teamId: number, repos: ReturnType<typeof repo>[]) {
  renders = 0
  useTeamStore.setState({
    teams: [team(1), team(2)],
    activeTeamId: teamId,
    fetchTeams: async () => undefined,
  } as never)
  useRepoStore.setState({
    repos,
    loading: false,
    fetchRepos: async () => undefined,
  } as never)
  useAgentStore.setState({ agents: [], fetchAgents: async () => undefined } as never)
  useUserStore.setState({ users: [] } as never)
  useCreateTaskStore.setState({ open: true })
}

let currentPath = ''
function LocationProbe() {
  currentPath = useLocation().pathname
  return null
}
function testLocation() {
  return currentPath
}

function renderDialog() {
  currentPath = ''
  return render(
    <MemoryRouter>
      <LocationProbe />
      <CreateTaskDialog />
    </MemoryRouter>,
  )
}

describe('创建任务层：选库回落不跨团队', () => {
  it('当前团队没有库、别的团队有库时，不预选别队的库，也不震荡', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    setup(2, [repo(10, 1)])
    renderDialog()
    // 修复前：回落到别队库 → 校验清空 → 再回落……渲染爆量并抛 Maximum update depth exceeded
    // 修复后：默认不预选别队库（repoId 保持 null → 行上「选择代码库」），但用户仍能手动选
    expect(screen.getByText('选择代码库')).toBeTruthy()
    expect(renders).toBeLessThan(RENDER_LIMIT)
    const loopErrors = spy.mock.calls.filter((args) =>
      String(args[0]).includes('Maximum update depth'),
    )
    expect(loopErrors).toHaveLength(0)
    spy.mockRestore()
  })

  it('当前团队有库时仍然自动选中该团队的第一个库', () => {
    setup(2, [repo(10, 1), repo(12, 2)])
    renderDialog()
    expect(screen.getByText('R12')).toBeTruthy()
  })

  it('A：当前团队没库、别队有库时显示「选择代码库」且可点，不显示「还没有代码库」', () => {
    setup(2, [repo(10, 1)])
    renderDialog()
    // 这是「还能选别队」的状态，不能显示成没库
    expect(screen.getByText('选择代码库')).toBeTruthy()
    expect(screen.queryByText('还没有代码库')).toBeNull()
    // 点击应当打开选择器，而不是被短路到代码库页
    fireEvent.click(screen.getByText('选择代码库'))
    expect(testLocation()).not.toBe('/repos')
  })

  it('A：不在底部重复提示（选择器本身就是入口）', () => {
    setup(2, [repo(10, 1)])
    renderDialog()
    expect(screen.queryByText(/先在代码库页添加或恢复一个代码库，再回来创建任务/)).toBeNull()
  })

  it('B：所有团队都没有可选库时才显示「还没有代码库」，点击去 /repos', () => {
    setup(2, [])
    renderDialog()
    expect(screen.getByText('还没有代码库')).toBeTruthy()
    fireEvent.click(screen.getByText('还没有代码库'))
    // MemoryRouter 下断言路由真的变了：路径写错（如曾经写的 /home/repos）会落到兜底 /home
    expect(testLocation()).toBe('/repos')
  })
})
