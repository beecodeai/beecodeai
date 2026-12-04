import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ user: { id: 7 } }),
}))
vi.mock('@/services/agent-client', () => ({
  onStatus: () => () => {},
  getClient: () => null,
}))

import { TaskList } from '@/pages/tasks/list'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'

const LONG_TEAM = '华东区智能制造事业部数字化交付与运维联合项目组'

function renderList() {
  return render(
    <MemoryRouter>
      <TaskList />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  useRepoStore.setState({
    repos: [
      { id: 1, teamId: 1, name: '验收代码库', repoType: 'git', gitUrl: 'x', localPath: null },
    ],
    loading: false,
    error: null,
  })
  useAgentStore.setState({ agents: [{ id: 11 }], loaded: true, loading: false, error: null })
  useTeamStore.setState({ teams: [{ id: 1, name: LONG_TEAM }], activeTeamId: 1 })
})

describe('任务列表标题栏的团队名', () => {
  it('长团队名单行截断，不换行把标题栏撑高', () => {
    renderList()

    const title = screen.getByRole('heading', { name: LONG_TEAM })
    // 截断靠 CSS：单行 + 省略号 + 允许收缩；缺任一都会退回换行、标题栏变高。
    expect(title).toHaveClass('truncate')
    expect(title).toHaveClass('min-w-0')
  })

  it('团队切换按钮允许收缩，右侧搜索与创建不被压缩', () => {
    renderList()

    const trigger = screen.getByRole('heading', { name: LONG_TEAM }).closest('button')
    expect(trigger).toHaveClass('min-w-0')

    // 右侧操作区必须 shrink-0，长名字才能压到标题、而不是挤走按钮。
    const search = screen.getByRole('button', { name: '搜索任务' })
    expect(search.parentElement).toHaveClass('shrink-0')
  })
})
