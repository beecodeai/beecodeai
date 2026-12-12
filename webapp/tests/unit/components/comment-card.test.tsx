/**
 * comment-card.test.tsx — 评论气泡样式回归测试 & 跨任务标签测试
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, matchPath, useLocation } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { CommentCard } from '@/components/tasks/comment-card'
import type { CommentEvent } from '@/lib/schemas/task-events'

const runtimeState = vi.hoisted(() => ({ userId: 1 as number | undefined }))
vi.mock('@/app/app-controller', () => ({
  useOptionalAppRuntime: () =>
    runtimeState.userId === undefined ? null : { user: { id: runtimeState.userId } },
}))

/** 辅助组件 — 显示当前路由 pathname */
function LocationDisplay() {
  return <span data-testid="location">{useLocation().pathname}</span>
}

const programComment: CommentEvent = {
  type: 'comment',
  id: 4,
  taskId: 1,
  authorId: 7,
  authorType: 'programToken',
  authorDisplayName: 'GitHub 消息轮询',
  programTokenOwnerUserId: 1,
  content: '程序写入的消息',
  createdAt: 1,
}

const humanComment: CommentEvent = {
  type: 'comment',
  id: 'c-1',
  taskId: 'i-1',
  authorId: 'Boss',
  authorType: 'user',
  content: '用户消息内容',
  createdAt: '2026-06-17T00:00:00Z',
}

const agentComment: CommentEvent = {
  type: 'comment',
  id: 'c-2',
  taskId: 'i-1',
  authorId: 'glm52',
  authorType: 'agent',
  content: 'Agent 消息内容',
  createdAt: '2026-06-17T00:00:01Z',
}

const systemComment: CommentEvent = {
  type: 'comment',
  id: 'c-3',
  taskId: 'i-1',
  authorId: null,
  authorType: 'system',
  content: 'PR 合并审计内容',
  createdAt: '2026-06-17T00:00:02Z',
  authorTaskId: null,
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

  it('已审 Agent 评论显示 1.5px primary 边框', () => {
    render(
      <MemoryRouter>
        <CommentCard comment={{ ...agentComment, reviewed: true }} agentDisplayName="glm52" />
      </MemoryRouter>,
    )
    const textEl = screen.getByText('Agent 消息内容')
    const bubble = findAncestorWithClass(textEl, 'bg-white')
    expect(bubble).not.toBeNull()
    expect(bubble).toHaveClass('border-[1.5px]')
    expect(bubble).toHaveClass('border-primary/40')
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

  it('将 canonical PR 合并 Markdown 作为普通 system 评论完整展示', () => {
    render(
      <MemoryRouter>
        <CommentCard
          comment={{
            ...systemComment,
            content: '### 变更已合并\n\n[#42](https://gitee.com/acme/mobile/pulls/42) 已合并',
          }}
        />
      </MemoryRouter>,
    )

    expect(screen.getByRole('heading', { name: '变更已合并' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '#42' })).toHaveAttribute(
      'href',
      'https://gitee.com/acme/mobile/pulls/42',
    )
    expect(screen.queryByText('Gitee 平台已确认合并')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看技术诊断' })).not.toBeInTheDocument()
  })

  it('纯成员操作只显示 canonical 变化摘要，不渲染空评论气泡', () => {
    render(
      <MemoryRouter>
        <CommentCard
          comment={{
            id: 10,
            taskId: 1,
            type: 'comment',
            authorId: null,
            authorType: 'user',
            createdAt: Date.now(),
            content: '',
            agentChanges: [
              {
                action: 'pause_agent',
                agentId: 1,
                fromStatus: 'active',
                toStatus: 'paused',
              },
            ],
          }}
        />
      </MemoryRouter>,
    )

    const summary = screen.getByText('智能体 1 已停用')
    expect(summary).toHaveClass('text-slate-400')
    expect(screen.queryByText('Boss')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '复制' })).not.toBeInTheDocument()
  })

  it('带正文的成员操作复用紧凑系统摘要和原评论气泡样式', () => {
    render(
      <MemoryRouter>
        <CommentCard
          comment={{
            ...humanComment,
            agentChanges: [
              {
                action: 'assign_role',
                role: 'executor',
                fromAgentId: 1,
                toAgentId: 2,
              },
            ],
          }}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('执行者 → 智能体 2')).toHaveClass('text-slate-400')
    const bubble = findAncestorWithClass(screen.getByText('用户消息内容'), 'bg-primary/10')
    expect(bubble).not.toBeNull()
    expect(document.querySelector('.bg-blue-50')).toBeNull()
    expect(document.querySelector('.bg-amber-50')).toBeNull()
  })

  // ---- 跨任务标签回归测试 ----

  it('agent 跨任务评论显示 repoName#taskId 标签，点击后导航到来源任务', () => {
    const crossTaskComment: CommentEvent = {
      ...agentComment,
      authorTaskId: 'task-cross-42',
    }
    render(
      <MemoryRouter initialEntries={['/home/tasks/current-task']}>
        <CommentCard
          comment={crossTaskComment}
          agentDisplayName="glm52"
          currentTaskId="current-task"
        />
        <LocationDisplay />
      </MemoryRouter>,
    )
    // 标签可见（标签拆成「via / 代码库 / #编号」三段，按可访问名断言）
    const tag = screen.getByRole('button', { name: 'via 未知代码库#task-cross-42' })
    expect(tag).toBeInTheDocument()
    // 点击后路由变为来源任务详情页
    fireEvent.click(tag)
    const pathname = screen.getByTestId('location').textContent
    expect(pathname).toBe('/home/tasks/task-cross-42')
    // 落点必须是已注册的任务详情路由；若跳去首页（catch-all 兜底）则匹配失败
    expect(matchPath('/home/tasks/:id', pathname!)).not.toBeNull()
  })

  it('同任务 agent 评论不显示跨任务标签', () => {
    const sameTaskComment: CommentEvent = {
      ...agentComment,
      authorTaskId: 'same-task',
    }
    render(
      <MemoryRouter>
        <CommentCard comment={sameTaskComment} agentDisplayName="glm52" currentTaskId="same-task" />
      </MemoryRouter>,
    )
    expect(screen.queryByText(/^via #/)).toBeNull()
  })

  it('human 评论即使携带不同 authorTaskId 也不显示标签', () => {
    const humanCrossComment: CommentEvent = {
      ...humanComment,
      authorTaskId: 'other-task',
    }
    render(
      <MemoryRouter>
        <CommentCard comment={humanCrossComment} currentTaskId="current-task" />
      </MemoryRouter>,
    )
    expect(screen.queryByText(/^via #/)).toBeNull()
  })
})
describe('CommentCard 程序令牌署名', () => {
  it('显示令牌名与 Puzzle 图标，owner 点击进入令牌详情', () => {
    runtimeState.userId = 1
    render(
      <MemoryRouter>
        <CommentCard comment={programComment} />
        <LocationDisplay />
      </MemoryRouter>,
    )
    const name = screen.getByRole('button', { name: 'GitHub 消息轮询' })
    fireEvent.click(name)
    expect(screen.getByTestId('location').textContent).toBe('/program-tokens/7')
  })

  it('非 owner 渲染纯文本，不可点', () => {
    runtimeState.userId = 2
    render(
      <MemoryRouter>
        <CommentCard comment={programComment} />
      </MemoryRouter>,
    )
    expect(screen.getByText('GitHub 消息轮询')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'GitHub 消息轮询' })).toBeNull()
  })
})
