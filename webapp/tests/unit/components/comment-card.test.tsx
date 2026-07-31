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

const systemComment: CommentEvent = {
  type: 'comment',
  id: 'c-3',
  task_id: 'i-1',
  author_id: null,
  author_type: 'system',
  content: 'PR 合并审计内容',
  created_at: '2026-06-17T00:00:02Z',
  author_task_id: 'other-task',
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

  it('system 评论明确显示为系统并使用独立的中性样式', () => {
    render(
      <MemoryRouter>
        <CommentCard comment={systemComment} currentTaskId="i-1" />
      </MemoryRouter>,
    )

    expect(screen.getByText('系统')).toBeInTheDocument()
    const bubble = findAncestorWithClass(screen.getByText('PR 合并审计内容'), 'bg-slate-50')
    expect(bubble).not.toBeNull()
    expect(bubble).toHaveClass('border-slate-200')
    expect(screen.queryByText(/^via #/)).toBeNull()
    expect(screen.queryByText('展开全文')).toBeNull()
  })

  it('将合并成功 system 评论显示为紧凑且可展开诊断的系统通知', () => {
    render(
      <MemoryRouter>
        <CommentCard
          comment={{
            ...systemComment,
            content: [
              '### PR/MR 合并成功',
              '',
              '- URL：https://gitee.com/acme/mobile/pulls/42',
              '- 平台：gitee',
              '- 操作时间：2026-07-31T08:00:00.000Z',
              '- CLI 结果：失败（exit 1）',
              '- 刷新状态：merged',
              '- 诊断：command reported an already merged pull request',
            ].join('\n'),
          }}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('Gitee 平台已确认合并')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '#42' })).toHaveAttribute(
      'href',
      'https://gitee.com/acme/mobile/pulls/42',
    )
    expect(screen.getByText('CLI 失败（exit 1）')).toBeInTheDocument()
    expect(screen.getByText('平台状态 merged')).toBeInTheDocument()
    expect(screen.queryByText(/command reported/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '查看技术诊断' }))
    expect(screen.getByText(/command reported an already merged/)).toBeInTheDocument()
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
