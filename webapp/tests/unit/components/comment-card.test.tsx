/**
 * comment-card.test.tsx — 评论气泡样式回归测试
 */
import { render, screen } from '@testing-library/react'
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

describe('CommentCard', () => {
  it('用户气泡使用 primary/10 背景且无阴影', () => {
    render(<CommentCard comment={humanComment} />)
    const bubble = screen.getByText('用户消息内容').closest('div')?.parentElement
    expect(bubble).toHaveClass('bg-primary/10')
    expect(bubble).not.toHaveClass('shadow-sm')
  })

  it('Agent 气泡使用白色背景且无边框', () => {
    render(<CommentCard comment={agentComment} agentDisplayName="glm52" />)
    const bubble = screen.getByText('Agent 消息内容').closest('div')?.parentElement
    expect(bubble).toHaveClass('bg-white')
    expect(bubble).not.toHaveClass('border')
    expect(bubble).not.toHaveClass('border-border')
  })
})
