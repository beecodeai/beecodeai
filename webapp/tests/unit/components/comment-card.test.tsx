/**
 * comment-card.test.tsx — 评论气泡样式回归测试 & 跨任务标签测试
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { describe, expect, it } from 'vitest'
import { CommentCard } from '@/components/tasks/comment-card'
import type { CommentEvent } from '@/lib/schemas/task-events'

/** 辅助组件 — 显示当前路由 pathname */
function LocationDisplay() {
  return <span data-testid="location">{useLocation().pathname}</span>
}

const humanComment: CommentEvent = {
  type: 'comment',
  id: 'c-1',
  task_id: 'i-1',
  author_id: 'Boss',
  author_type: 'human',
  content: '用户消息内容',
  created_at: '2026-06-17T00:00:00Z',
}

const agentComment: CommentEvent = {
  type: 'comment',
  id: 'c-2',
  task_id: 'i-1',
  author_id: 'glm52',
  author_type: 'agent',
  content: 'Agent 消息内容',
  created_at: '2026-06-17T00:00:01Z',
}

/**
 * 从文本元素向上查找包含指定 class 的祖先元素
 */
function findAncestorWithClass(el: Element, className: string): Element | null {
  let current: Element | null = el
  while (current) {
    if (current.classList.contains(className)) return current
    current = current.parentElement
  }
  return null
}

describe('CommentCard', () => {
  it('用户气泡使用 primary/10 背景且无阴影', () => {
    render(
      <MemoryRouter>
        <CommentCard comment={humanComment} />
      </MemoryRouter>,
    )
    const textEl = screen.getByText('用户消息内容')
    const bubble = findAncestorWithClass(textEl, 'bg-primary/10')
    expect(bubble).not.toBeNull()
    expect(bubble).not.toHaveClass('shadow-sm')
  })

  it('Agent 气泡使用白色背景且无边框', () => {
    render(
      <MemoryRouter>
        <CommentCard comment={agentComment} agentDisplayName="glm52" />
      </MemoryRouter>,
    )
    const textEl = screen.getByText('Agent 消息内容')
    const bubble = findAncestorWithClass(textEl, 'bg-white')
    expect(bubble).not.toBeNull()
    expect(bubble).not.toHaveClass('border')
    expect(bubble).not.toHaveClass('border-border')
  })

  // ---- 跨任务标签回归测试 ----

  it('agent 跨任务评论显示 via #task_id 标签，点击后导航到来源任务', () => {
    const crossTaskComment: CommentEvent = {
      ...agentComment,
      author_task_id: 'task-cross-42',
    }
    render(
      <MemoryRouter initialEntries={['/tasks/current-task']}>
        <CommentCard
          comment={crossTaskComment}
          agentDisplayName="glm52"
          currentTaskId="current-task"
        />
        <LocationDisplay />
      </MemoryRouter>,
    )
    // 标签可见
    const tag = screen.getByText('via #task-cross-42')
    expect(tag).toBeInTheDocument()
    // 点击后路由变为 /tasks/task-cross-42
    fireEvent.click(tag)
    expect(screen.getByTestId('location').textContent).toBe('/tasks/task-cross-42')
  })

  it('同任务 agent 评论不显示 via #task_id 标签', () => {
    const sameTaskComment: CommentEvent = {
      ...agentComment,
      author_task_id: 'same-task',
    }
    render(
      <MemoryRouter>
        <CommentCard comment={sameTaskComment} agentDisplayName="glm52" currentTaskId="same-task" />
      </MemoryRouter>,
    )
    expect(screen.queryByText(/^via #/)).toBeNull()
  })

  it('human 评论即使携带不同 author_task_id 也不显示标签', () => {
    const humanCrossComment: CommentEvent = {
      ...humanComment,
      author_task_id: 'other-task',
    }
    render(
      <MemoryRouter>
        <CommentCard comment={humanCrossComment} currentTaskId="current-task" />
      </MemoryRouter>,
    )
    expect(screen.queryByText(/^via #/)).toBeNull()
  })
})
