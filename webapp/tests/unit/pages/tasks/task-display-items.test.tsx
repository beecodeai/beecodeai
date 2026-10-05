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
              authorType: 'human',
              authorTaskId: null,
              createdAt,
              content:
                '[🎫 account.env](mention://attachment/20260911/11111111-1111-4111-8111-111111111111.env)',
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
})
