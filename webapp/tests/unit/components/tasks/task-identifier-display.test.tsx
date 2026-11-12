import { render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RecurringTaskCard } from '@/components/tasks/recurring-task-card'
import { TaskCard } from '@/components/tasks/task-card'
import { TaskDetailHeader } from '@/components/tasks/task-detail-header'
import { TaskIdentifierLine } from '@/components/tasks/task-identifier-line'
import { useRepoStore } from '@/services/repo-store'
import { createInitialTaskConfig } from '@/services/task-state-machine'

/**
 * 任务编号统一显示「代码库#任务ID」，不再拼团队前缀。
 *
 * task.teamName 已从 webapp 的 TaskConfig 移除；这里故意多带一个 teamName，
 * 锁住「即使服务端仍返回，也不出现在任务编号展示里」。
 */
const task = {
  ...createInitialTaskConfig(),
  id: 101,
  repoId: 1,
  teamId: 7,
  teamName: '验收团队',
  repoName: '验收代码库',
  title: '任务编号展示',
  isRecurring: true,
  recurrenceRule: 'FREQ=DAILY',
  dtstart: 0,
}

beforeEach(() => {
  useRepoStore.setState({
    repos: [
      {
        id: 1,
        teamId: 7,
        teamName: '验收团队',
        name: '验收代码库',
        repoType: 'git',
        computerId: null,
        gitUrl: null,
        branch: 'main',
        description: null,
        subdirectory: null,
        localPath: null,
        allowInitScript: false,
        initSh: null,
        workdirCacheJson: null,
        initSource: 'repo_file',
        workdirCacheSource: 'repo_file',
        pinnedAt: null,
        createdAt: 0,
        updatedAt: 0,
        deletedAt: null,
      },
    ],
  })
})

describe('任务编号不显示团队前缀', () => {
  it('任务列表卡片和重复任务卡片只显示代码库#任务ID', () => {
    const { container: card } = render(
      <TaskCard timeBasis="read" task={task} isUnread={false} onClick={vi.fn()} />,
    )
    expect(card.textContent).toContain('验收代码库')
    expect(card.textContent).toContain('#101')
    expect(card.textContent).not.toContain('验收团队')

    const { container: recurring } = render(
      <RecurringTaskCard
        timeBasis="read"
        task={task}
        isUnread={false}
        onTrigger={vi.fn()}
        onClickTask={vi.fn()}
      />,
    )
    expect(recurring.textContent).toContain('验收代码库')
    expect(recurring.textContent).toContain('#101')
    expect(recurring.textContent).not.toContain('验收团队')
  })

  it('任务详情页头和详情设置页标识行只显示代码库#任务ID', () => {
    const { container: header } = render(
      <MemoryRouter>
        <TaskDetailHeader task={task} repoName="验收代码库" />
      </MemoryRouter>,
    )
    expect(header.textContent).toContain('验收代码库#101')
    expect(header.textContent).not.toContain('验收团队')

    const { container: line } = render(
      <TaskIdentifierLine task={task} repoName="验收代码库" copied={false} onCopy={vi.fn()} />,
    )
    expect(line.textContent).toContain('验收代码库#101')
    expect(line.textContent).not.toContain('验收团队')
  })

  it('代码库缺失时回退「未知代码库#任务ID」', () => {
    const { container } = render(
      <TaskIdentifierLine
        task={{ ...task, repoId: null }}
        repoName={null}
        copied={false}
        onCopy={vi.fn()}
      />,
    )
    expect(container.textContent).toContain('未知代码库#101')
    expect(container.textContent).not.toContain('验收团队')
  })
})
