/**
 * comment-card.test.tsx — 评论气泡样式回归测试
 */
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { CommentCard } from '@/components/tasks/comment-card'
import type { CommentEvent } from '@/lib/schemas/task-events'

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
})
