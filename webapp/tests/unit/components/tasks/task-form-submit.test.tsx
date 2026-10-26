import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskForm } from '@/components/tasks/task-form.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import type { RepoConfig } from '@/services/repo-store.js'
import { useTaskStore } from '@/services/task-store.js'
import type { TeamConfig } from '@/services/team-store.js'

vi.mock('@/components/tasks/task-message-editor.js', () => ({
  TaskMessageEditor: () => <div />,
}))
vi.mock('@/components/team-picker.js', () => ({
  TeamPicker: ({
    visible,
    teams,
    onSelect,
  }: {
    visible: boolean
    teams: { id: number; name: string }[]
    onSelect: (id: number) => void
  }) =>
    visible ? (
      <div>
        {teams.map((team) => (
          <button key={team.id} type="button" onClick={() => onSelect(team.id)}>
            {team.name}
          </button>
        ))}
      </div>
    ) : null,
}))
vi.mock('@/components/tasks/recurring-settings.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/tasks/recurring-settings.js')>()
  return { ...original, RecurringSettings: () => <div /> }
})

describe('TaskForm submit', () => {
  it('ignores repeated submit events while the create request is in flight', async () => {
    let finish!: () => void
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    render(
      <TaskForm
        repos={[{ id: 1, name: 'repo', teamId: 1 } as unknown as RepoConfig]}
        teams={[{ id: 1, name: '团队一' } as unknown as TeamConfig]}
        defaultTeamId={1}
        agents={[]}
        onSubmit={onSubmit}
      />,
    )
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: 'Task' },
    })
    const button = await screen.findByRole('button', { name: '创建任务' })
    await waitFor(() => expect(button).toBeEnabled())

    fireEvent.click(button)
    fireEvent.click(button)

    expect(onSubmit).toHaveBeenCalledOnce()
    finish()
  })
})

describe('TaskForm repo choice', () => {
  const teams = [
    { id: 1, name: '团队一' },
    { id: 2, name: '团队二' },
  ] as unknown as TeamConfig[]
  const repos = [
    { id: 1, name: '库一', teamId: 1 },
    { id: 2, name: '库二', teamId: 2 },
  ] as unknown as RepoConfig[]

  beforeEach(() => {
    useTaskStore.setState({ taskById: {} })
  })

  it('没有团队上下文时默认选中计数第一项', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    useTaskStore.setState({
      taskById: {
        1: { id: 1, teamId: 2, status: 'open' } as unknown as TaskConfig,
        2: { id: 2, teamId: 2, status: 'open' } as unknown as TaskConfig,
      },
    })
    render(<TaskForm repos={repos} teams={teams} agents={[]} onSubmit={onSubmit} />)
    expect(screen.getByRole('button', { name: '团队二' })).toHaveClass('bg-foreground')
    expect(screen.getByRole('button', { name: '库二' })).toHaveClass('bg-foreground')

    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: '默认团队' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ teamId: 2, repoId: 2 })
  })

  it('submits the default repoId', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    render(
      <TaskForm repos={repos} teams={teams} defaultTeamId={1} agents={[]} onSubmit={onSubmit} />,
    )
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: '有库任务' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ teamId: 1, repoId: 1 })
  })

  it('switches team and replaces the repo with one from the new team', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    render(
      <TaskForm repos={repos} teams={teams} defaultTeamId={1} agents={[]} onSubmit={onSubmit} />,
    )
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: '换团队' },
    })
    fireEvent.click(screen.getByRole('button', { name: '团队二' }))
    // 点选只切选中态，不把团队二换到第一。
    expect(
      screen.getAllByRole('button', { name: /^团队[一二]$/ }).map((button) => button.textContent),
    ).toEqual(['团队一', '团队二'])
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '库二' })).toHaveClass('bg-foreground'),
    )
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ teamId: 2, repoId: 2 })
  })

  it('opens the team picker from 更多… when there are more than four teams', async () => {
    const manyTeams = Array.from({ length: 6 }, (_, index) => ({
      id: index + 1,
      name: `团队${String(index + 1)}`,
    })) as unknown as TeamConfig[]
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    render(
      <TaskForm
        repos={repos}
        teams={manyTeams}
        defaultTeamId={1}
        agents={[]}
        onSubmit={onSubmit}
      />,
    )

    expect(screen.queryByRole('button', { name: '团队5' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '更多…' }))
    fireEvent.click(screen.getByRole('button', { name: '团队5' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '团队5' })).toHaveClass('bg-foreground'),
    )
    expect(
      screen.getAllByRole('button', { name: /^团队\d$/ }).map((button) => button.textContent),
    ).toEqual(['团队1', '团队2', '团队3', '团队4', '团队5'])
    expect(screen.queryByRole('button', { name: '团队6' })).toBeNull()
  })

  it('selects the first repo when repos arrive after the form', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    const { rerender } = render(
      <TaskForm repos={[]} teams={teams} defaultTeamId={1} agents={[]} onSubmit={onSubmit} />,
    )
    fireEvent.change(screen.getByPlaceholderText('输入任务标题...'), {
      target: { value: '晚到库' },
    })
    rerender(
      <TaskForm repos={repos} teams={teams} defaultTeamId={1} agents={[]} onSubmit={onSubmit} />,
    )
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '库一' })).toHaveClass('bg-foreground'),
    )
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ teamId: 1, repoId: 1 })
  })
})

describe('TaskForm repo availability', () => {
  it('hides builtin repos without gitUrl and explains the empty state', () => {
    const repos = [
      {
        id: 1,
        name: '创建中',
        teamId: 1,
        repoType: 'builtin_gitea',
        gitUrl: null,
        localPath: null,
        pinnedAt: null,
      },
      {
        id: 2,
        name: '可用库',
        teamId: 1,
        repoType: 'builtin_gitea',
        gitUrl: 'http://gitea.test/o/r.git',
        localPath: null,
        pinnedAt: null,
      },
    ] as unknown as RepoConfig[]

    const { rerender } = render(
      <TaskForm
        repos={[repos[0]!]}
        teams={[{ id: 1, name: '团队一' } as unknown as TeamConfig]}
        defaultTeamId={1}
        agents={[]}
        onSubmit={vi.fn()}
      />,
    )
    expect(screen.queryByText('创建中')).not.toBeInTheDocument()
    expect(
      screen.getByText('代码库暂不可用：Gitea 仓库不可用或还在创建中，请先在代码库详情处理'),
    ).toBeInTheDocument()

    rerender(
      <TaskForm
        repos={repos}
        teams={[{ id: 1, name: '团队一' } as unknown as TeamConfig]}
        defaultTeamId={1}
        agents={[]}
        onSubmit={vi.fn()}
      />,
    )
    expect(screen.getAllByText('可用库').length).toBeGreaterThan(0)
    expect(screen.queryByText('创建中')).not.toBeInTheDocument()
  })
})
