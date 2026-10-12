import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskDisplayItemContent } from '@/pages/tasks/task-display-items'
import { pullRequestProjectionKey } from '@/services/pull-request-projection'
import { useTaskStore } from '@/services/task-store'

describe('TaskDisplayItemContent', () => {
  beforeEach(() => {
    useTaskStore.setState({ pullRequestStates: {} })
  })

  it('renders auto follow-up as one system comment without an event heading', () => {
    render(
      <MemoryRouter>
        <TaskDisplayItemContent
          item={{
            id: 1,
            taskId: 42,
            type: 'auto_follow_up',
            authorId: null,
            authorType: 'system',
            authorTaskId: null,
            createdAt: new Date(2026, 0, 2, 3, 4, 5).getTime(),
            content: '请继续推进任务',
          }}
          taskId={42}
          getAgentName={(agentId) => String(agentId)}
          onMentionClick={vi.fn()}
          onRetry={vi.fn()}
          expanded={false}
          onToggleExpand={vi.fn()}
          onPullRequestClick={vi.fn()}
          onPreviewRequest={vi.fn()}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('请继续推进任务')).toBeInTheDocument()
    expect(screen.queryByText('自动跟进')).not.toBeInTheDocument()
    expect(document.querySelectorAll('.comment-card-container')).toHaveLength(1)
  })

  it('renders child_event as a comment card with its source-event link', () => {
    render(
      <MemoryRouter>
        <TaskDisplayItemContent
          item={{
            id: 2,
            taskId: 42,
            type: 'child_event',
            authorId: null,
            authorType: 'system',
            authorTaskId: null,
            createdAt: new Date(2026, 0, 2, 3, 4, 5).getTime(),
            relatedTaskId: 43,
            workflowAction: 'request-review',
            oldStage: 'developing',
            newStage: 'reviewing',
            content: '[子任务「Child」提交成果：实施 → 审查](mention://taskevent/43/9)',
          }}
          taskId={42}
          getAgentName={(agentId) => String(agentId)}
          onMentionClick={vi.fn()}
          onRetry={vi.fn()}
          expanded={false}
          onToggleExpand={vi.fn()}
          onPullRequestClick={vi.fn()}
          onPreviewRequest={vi.fn()}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('子任务「Child」提交成果：实施 → 审查')).toBeInTheDocument()
    expect(document.querySelectorAll('.comment-card-container')).toHaveLength(1)
  })

  it('keeps temporary credentials sent after a reopen available', () => {
    const renderComment = (createdAt: number) =>
      render(
        <MemoryRouter>
          <TaskDisplayItemContent
            item={{
              id: createdAt,
              taskId: 42,
              type: 'comment',
              authorId: null,
              authorType: 'user',
              authorTaskId: null,
              createdAt,
              content: '[🎫 account.env](mention://attachment/1.env)',
            }}
            taskId={42}
            getAgentName={(agentId) => String(agentId)}
            onMentionClick={vi.fn()}
            onRetry={vi.fn()}
            expanded={false}
            onToggleExpand={vi.fn()}
            onPullRequestClick={vi.fn()}
            onPreviewRequest={vi.fn()}
          />
        </MemoryRouter>,
      )

    const beforeClose = renderComment(100)
    expect(screen.getByRole('link', { name: '🎫 account.env' })).toBeInTheDocument()
    beforeClose.unmount()

    renderComment(300)
    expect(screen.getByRole('link', { name: '🎫 account.env' })).toBeInTheDocument()
    expect(screen.queryByText('已随任务删除')).not.toBeInTheDocument()
  })

  it('reads the PR projection from the global store for comment links', () => {
    const href = 'https://github.com/acme/app/pull/42'
    const link = {
      href,
      canonicalUrl: href,
      platform: 'github',
      host: 'github.com',
      repositoryPath: 'acme/app',
      number: 42,
    }
    useTaskStore.setState({
      pullRequestStates: {
        [pullRequestProjectionKey(link)]: {
          state: 'open',
          lastRefreshedAt: 1,
          merging: true,
        },
      },
    })
    render(
      <MemoryRouter>
        <TaskDisplayItemContent
          item={{
            id: 9,
            taskId: 42,
            type: 'comment',
            authorId: 1,
            authorType: 'agent',
            createdAt: 1,
            content: `[PR](${href})`,
            pullRequestLinks: [link],
          }}
          taskId={42}
          getAgentName={(agentId) => String(agentId)}
          onMentionClick={vi.fn()}
          onRetry={vi.fn()}
          expanded={false}
          onToggleExpand={vi.fn()}
          onPullRequestClick={vi.fn()}
          onPreviewRequest={vi.fn()}
        />
      </MemoryRouter>,
    )
    expect(screen.getByText('合并中')).toBeInTheDocument()
  })

  it('normalizes the task description into CommentCard and renders its PR link as a card', () => {
    const href = 'https://github.com/acme/app/pull/42'
    const link = {
      href,
      canonicalUrl: href,
      platform: 'github',
      host: 'github.com',
      repositoryPath: 'acme/app',
      number: 42,
    }
    useTaskStore.setState({
      pullRequestStates: {
        [pullRequestProjectionKey(link)]: {
          state: 'open',
          lastRefreshedAt: 1,
          merging: true,
        },
      },
    })
    const onPullRequestClick = vi.fn()
    render(
      <MemoryRouter>
        <TaskDisplayItemContent
          item={{
            type: 'task_description',
            id: '42__description',
            description: `请合并这个变更：[PR](${href})`,
            createdAt: 1,
            createdByUserId: null,
            pullRequestLinks: [link],
          }}
          taskId={42}
          getAgentName={(agentId) => String(agentId)}
          getUserName={(userId) => `用户${userId}`}
          onMentionClick={vi.fn()}
          onRetry={vi.fn()}
          expanded={false}
          onToggleExpand={vi.fn()}
          onPullRequestClick={onPullRequestClick}
          onPreviewRequest={vi.fn()}
        />
      </MemoryRouter>,
    )
    expect(document.querySelectorAll('.comment-card-container')).toHaveLength(1)
    expect(screen.getByText('变更 #42')).toBeInTheDocument()
    expect(screen.getByText('合并中')).toBeInTheDocument()
    screen.getByRole('button', { name: 'GitHub 变更 acme/app 42' }).click()
    expect(onPullRequestClick).toHaveBeenCalledTimes(1)
  })

  it('renders a description link as a plain link when no PR links are provided', () => {
    const href = 'https://github.com/acme/app/pull/42'
    render(
      <MemoryRouter>
        <TaskDisplayItemContent
          item={{
            type: 'task_description',
            id: '42__description',
            description: `请合并这个变更：[PR](${href})`,
            createdAt: 1,
            createdByUserId: null,
          }}
          taskId={42}
          getAgentName={(agentId) => String(agentId)}
          getUserName={(userId) => `用户${userId}`}
          onMentionClick={vi.fn()}
          onRetry={vi.fn()}
          expanded={false}
          onToggleExpand={vi.fn()}
          onPullRequestClick={vi.fn()}
          onPreviewRequest={vi.fn()}
        />
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: 'PR' })).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'GitHub 变更 acme/app 42' }),
    ).not.toBeInTheDocument()
  })
})
