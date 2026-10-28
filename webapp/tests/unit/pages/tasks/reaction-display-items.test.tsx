import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { ReactionEvent, TaskEvent } from '@/lib/schemas/task-events'
import {
  buildTaskDisplayItems,
  type TaskDisplayItem,
  TaskDisplayItemContent,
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
        onPreviewRequest={vi.fn()}
      />
    </MemoryRouter>,
  )
}

describe('buildTaskDisplayItems reactions', () => {
  it('turns every reaction into its own chip, groups same content, and dedupes exact repeats', () => {
    const items = buildTaskDisplayItems(undefined, [
      comment(1),
      reaction(2, 1, '👍', 7),
      reaction(3, 1, '✅', 8),
      reaction(4, 1, '👍', 8),
      reaction(5, 1, '✅', 7),
      reaction(6, 1, '👍', 7),
    ])

    expect(items).toHaveLength(1)
    // 同 content 相邻（👍 组后接 ✅ 组），组内按作者首次出现顺序；精确重复只保留一条
    expect(items[0]?.reactions).toEqual([
      { content: '👍', agentIds: [7] },
      { content: '👍', agentIds: [8] },
      { content: '✅', agentIds: [8] },
      { content: '✅', agentIds: [7] },
    ])
  })

  it('renders one chip per reaction with its Agent name and no click target', () => {
    renderItem({
      ...comment(1),
      reactions: [
        { content: '👍', agentIds: [7] },
        { content: '👍', agentIds: [8] },
        { content: '✅', agentIds: [8] },
      ],
    })

    expect(screen.getAllByText('👍')).toHaveLength(2)
    expect(screen.getAllByText('Agent 8')).toHaveLength(2)
    // 作者名与 chip 名同名（authorId=7）；取 chip 内的名称 span
    const name = screen
      .getAllByText('Agent 7')
      .find((element) => element.className.includes('whitespace-normal'))
    expect(name).toBeTruthy()
    expect(name?.closest('button')).toBeNull()
    // 名称须换行展示，不能截断（review blocking）
    expect(name?.className).not.toContain('truncate')
  })

  it('right-aligns the chip row for Human messages', () => {
    renderItem({
      ...comment(1),
      authorType: 'user',
      authorId: 1,
      reactions: [{ content: '✅', agentIds: [8] }],
    })

    const name = screen
      .getAllByText('Agent 8')
      .find((element) => element.className.includes('whitespace-normal'))
    // name span -> chip span -> chip 行容器
    expect(name?.parentElement?.parentElement?.className).toContain('justify-end')
  })

  it('drops a reaction whose target event is not displayed', () => {
    const items = buildTaskDisplayItems(undefined, [reaction(2, 999, '👍', 7)])

    expect(items).toHaveLength(0)
  })

  it('centers chips under a no-content system event regardless of author', () => {
    renderItem({
      id: 20,
      taskId: 42,
      type: 'tasks_linked',
      authorId: 1,
      authorType: 'user',
      authorTaskId: null,
      createdAt: 20,
      relatedTaskId: 43,
      reactions: [{ content: '✅', agentIds: [8] }],
    })

    const name = screen
      .getAllByText('Agent 8')
      .find((element) => element.className.includes('whitespace-normal'))
    expect(name?.parentElement?.parentElement?.className).toContain('justify-center')
  })

  it('renders chips under a system event card (workflow_action path)', () => {
    renderItem({
      id: 10,
      taskId: 42,
      type: 'workflow_action',
      authorId: 7,
      authorType: 'agent',
      authorTaskId: 42,
      createdAt: 10,
      content: '进入审查',
      workflowAction: 'request-review',
      oldStage: 'developing',
      newStage: 'reviewing',
      reactions: [{ content: '👍', agentIds: [8] }],
    })

    expect(screen.getByText('👍')).toBeInTheDocument()
    expect(screen.getByText('Agent 8')).toBeInTheDocument()
  })

  it('renders a ❌ chip for a reviewer reject comment and keeps the reason comment in the timeline', () => {
    const target = comment(1)
    const reject: TaskEvent = {
      id: 2,
      taskId: 42,
      type: 'comment',
      authorId: 8,
      authorType: 'agent',
      authorTaskId: 42,
      createdAt: 2,
      content: '缺少测试用例',
      workflowAction: 'reject',
      reactionToEventId: 1,
    }

    const items = buildTaskDisplayItems(undefined, [target, reject])

    expect(items).toHaveLength(2)
    expect(items[0]?.reactions).toEqual([{ content: '❌', agentIds: [8] }])
    expect(items[0]).not.toMatchObject({ reviewed: true })
    expect(items[1]).toMatchObject({ type: 'comment', content: '缺少测试用例' })
  })

  it('renders a ✅ chip for accept without adding a timeline comment', () => {
    const accepted: ReactionEvent = {
      ...reaction(2, 1, '', 8),
      workflowAction: 'accept',
    }

    const items = buildTaskDisplayItems(undefined, [comment(1), accepted])

    expect(items).toHaveLength(1)
    expect(items[0]?.reactions).toEqual([{ content: '✅', agentIds: [8] }])
  })

  it('renders short accept text as the chip content', () => {
    const accepted: ReactionEvent = {
      ...reaction(2, 1, '收到', 8),
      workflowAction: 'accept',
    }

    const items = buildTaskDisplayItems(undefined, [comment(1), accepted])

    expect(items).toHaveLength(1)
    expect(items[0]?.reactions).toEqual([{ content: '收到', agentIds: [8] }])
  })

  it('shows an accept comment with review content as a normal timeline item', () => {
    const accepted: TaskEvent = {
      ...comment(2),
      authorId: 8,
      content: '复核：136/136 测试通过；无 blocking。',
      workflowAction: 'accept',
      reactionToEventId: 1,
    }

    const items = buildTaskDisplayItems(undefined, [comment(1), accepted])

    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ id: 1, reviewed: true })
    expect(items[0]?.reactions).toEqual([{ content: '✅', agentIds: [8] }])

    const rendered = renderItem(items[1] as TaskDisplayItem)
    expect(rendered.getByText(/136\/136/)).toBeTruthy()
  })

  it('derives reviewed from an accept reaction in the event stream', () => {
    const accepted: ReactionEvent = {
      ...reaction(2, 1, '', 8),
      workflowAction: 'accept',
    }

    const items = buildTaskDisplayItems(undefined, [comment(1), accepted])

    expect(items[0]).toMatchObject({ id: 1, reviewed: true })
  })

  it('does not derive reviewed from a plain reaction', () => {
    const items = buildTaskDisplayItems(undefined, [comment(1), reaction(2, 1, '👍', 8)])

    expect(items[0]).not.toMatchObject({ reviewed: true })
  })

  it('does not derive reviewed from an optimistic accept before the server confirms', () => {
    const pending = {
      ...reaction(-1, 1, '', 8),
      authorId: null,
      authorType: 'user' as const,
      workflowAction: 'accept' as const,
      optimisticStatus: 'pending' as const,
      optimisticKey: 'opt-accept',
    } as ReactionEvent

    const items = buildTaskDisplayItems(undefined, [comment(1), pending])

    expect(items[0]).not.toMatchObject({ reviewed: true })
  })

  it('renders an owner reject as a system event with no chip', () => {
    const ownerReject: TaskEvent = {
      id: 2,
      taskId: 42,
      type: 'workflow_action',
      authorId: 1,
      authorType: 'user',
      authorTaskId: null,
      createdAt: 2,
      content: '退回',
      workflowAction: 'reject',
      oldStage: 'acceptance',
      newStage: 'developing',
    }

    const items = buildTaskDisplayItems(undefined, [comment(1), ownerReject])

    expect(items).toHaveLength(2)
    expect(items[0]?.reactions).toBeUndefined()
    expect(items[1]?.type).toBe('workflow_action')
  })
})
