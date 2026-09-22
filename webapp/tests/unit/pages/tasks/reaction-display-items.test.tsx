import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { ReactionEvent, TaskEvent } from '@/lib/schemas/task-events'
import {
  buildTaskDisplayItems,
  TaskDisplayItemContent,
  type TaskDisplayItem,
} from '@/pages/tasks/task-display-items'

function comment(id: number): TaskEvent {
  return {
    id,
    taskId: 42,
    type: 'comment',
    authorId: 7,
    authorType: 'agent',
    authorTaskId: 42,
    createdAt: id,
    content: 'hello',
  }
}

function reaction(
  id: number,
  reactionToEventId: number,
  content: string,
  authorId: number,
): ReactionEvent {
  return {
    id,
    taskId: 42,
    type: 'reaction',
    authorId,
    authorType: 'agent',
    authorTaskId: 42,
    createdAt: id,
    content,
    reactionToEventId,
  }
}

function renderItem(item: TaskDisplayItem) {
  return render(
    <MemoryRouter>
      <TaskDisplayItemContent
        item={item}
        taskId={42}
        getAgentName={(agentId) => `Agent ${agentId}`}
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
}

describe('buildTaskDisplayItems reactions', () => {
  it('aggregates same content, dedupes the same agent, and keeps different content separate', () => {
    const items = buildTaskDisplayItems(undefined, [
      comment(1),
      reaction(2, 1, '👍', 7),
      reaction(3, 1, '👍', 7),
      reaction(4, 1, '👍', 8),
      reaction(5, 1, '✅', 8),
    ])

    expect(items).toHaveLength(1)
    expect(items[0]?.reactions).toEqual([
      { content: '👍', agentIds: [7, 8] },
      { content: '✅', agentIds: [8] },
    ])
  })

  it('renders chips inline with all Agent names and no click target', () => {
    renderItem({
      ...comment(1),
      reactions: [
        { content: '👍', agentIds: [7, 8] },
        { content: '✅', agentIds: [8] },
      ],
    })

    expect(screen.getByText('👍')).toBeInTheDocument()
    expect(screen.getByText('Agent 7、Agent 8')).toBeInTheDocument()
    expect(screen.getByText('Agent 7、Agent 8').closest('button')).toBeNull()
  })

  it('falls back to a standalone chip row when the target event is not displayed', () => {
    const items = buildTaskDisplayItems(undefined, [reaction(2, 999, '👍', 7)])

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ type: 'reaction', reactionToEventId: 999 })
    expect(items[0]?.reactions).toEqual([{ content: '👍', agentIds: [7] }])
  })
})
