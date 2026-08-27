import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { TaskDisplayItemContent } from '@/pages/tasks/task-display-items'

describe('TaskDisplayItemContent', () => {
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
          pullRequestStates={{}}
          onPreviewRequest={vi.fn()}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('请继续推进任务')).toBeInTheDocument()
    expect(screen.queryByText('自动跟进')).not.toBeInTheDocument()
    expect(document.querySelectorAll('.comment-card-container')).toHaveLength(1)
  })
})
