import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { PROCESS_ROW_HEIGHT } from '@/components/tasks/process-event-row'
import {
  buildTaskDisplayItems,
  estimateTaskDisplayItems,
  isBriefingEvent,
  isProcessItem,
  processEventHeader,
  processEventTag,
  type TaskDisplayItem,
  TaskDisplayItemContent,
} from '@/pages/tasks/task-display-items'

const BASE = {
  taskId: 42,
  authorId: null,
  authorType: 'system' as const,
  authorTaskId: null,
  createdAt: new Date(2026, 0, 2, 3, 4, 5).getTime(),
}

function item(overrides: Partial<TaskDisplayItem> & Pick<TaskDisplayItem, 'id' | 'type'>) {
  return { ...BASE, ...overrides } as TaskDisplayItem
}

describe('呈报判定', () => {
  it('只认服务端的 briefing 字段，不看正文里有没有 mention 文本', () => {
    const briefing = item({
      id: 1,
      type: 'comment',
      authorType: 'agent',
      content: '[@boss](mention://user/1) 提案正文',
    })
    const process = item({
      id: 2,
      type: 'comment',
      authorType: 'agent',
      content: '[@boss](mention://user/1) 历史数据没有字段',
    })
    expect(isBriefingEvent({ ...briefing, briefing: true })).toBe(true)
    // 字段缺席时按 false 处理：展示层不再自己写正则。
    expect(isBriefingEvent(process)).toBe(false)
  })

  it('用户评论、程序令牌、系统评论都不是呈报', () => {
    expect(
      isBriefingEvent({
        ...item({ id: 1, type: 'comment', authorType: 'user', content: 'x' }),
        briefing: true,
      }),
    ).toBe(false)
    expect(
      isBriefingEvent({
        ...item({ id: 2, type: 'comment', authorType: 'programToken', content: 'x' }),
        briefing: true,
      }),
    ).toBe(false)
  })
})

describe('过程项分类', () => {
  it('任务描述、用户评论、呈报、无正文系统事件都不进过程层', () => {
    expect(isProcessItem(item({ id: 1, type: 'task_created', content: '描述' }))).toBe(false)
    expect(
      isProcessItem(item({ id: 2, type: 'comment', authorType: 'user', content: '我的话' })),
    ).toBe(false)
    // 已审的呈报是完整卡片。
    expect(
      isProcessItem({
        ...item({
          id: 3,
          type: 'comment',
          authorType: 'agent',
          content: '[@boss](mention://user/1) 呈报',
        }),
        briefing: true,
        reviewed: true,
      }),
    ).toBe(false)
    // 未审的呈报折两行：汇报也是呈报，也要审过才算定稿。
    expect(
      isProcessItem({
        ...item({
          id: 31,
          type: 'comment',
          authorType: 'agent',
          content: '[@boss](mention://user/1) 未审呈报',
        }),
        briefing: true,
      }),
    ).toBe(true)
    expect(isProcessItem(item({ id: 4, type: 'agents_updated', changes: [] }))).toBe(false)
    expect(isProcessItem(item({ id: 5, type: 'task_closed' }))).toBe(false)
  })

  it('用户手动触发任务仍然是过程消息，不因为作者是 user 就整条展开', () => {
    expect(
      isProcessItem(
        item({
          id: 21,
          type: 'task_triggered',
          authorType: 'user',
          authorId: 1,
          content: '提示：',
        }),
      ),
    ).toBe(true)
    // 用户自己写的评论与流程动作正文仍走完整卡。
    expect(
      isProcessItem(
        item({ id: 22, type: 'comment', authorType: 'user', authorId: 1, content: '我的话' }),
      ),
    ).toBe(false)
    expect(
      isProcessItem(
        item({
          id: 23,
          type: 'workflow_action',
          authorType: 'user',
          authorId: 1,
          workflowAction: 'end',
          content: '结束',
        }),
      ),
    ).toBe(false)
  })

  it('Agent 过程评论、程序令牌、自动跟进、子任务、任务触发、变更合并、带正文流程动作都进过程层', () => {
    expect(
      isProcessItem(item({ id: 1, type: 'comment', authorType: 'agent', content: '过程' })),
    ).toBe(true)
    expect(
      isProcessItem(item({ id: 2, type: 'comment', authorType: 'programToken', content: '邮件' })),
    ).toBe(true)
    expect(isProcessItem(item({ id: 3, type: 'auto_follow_up', content: '请继续推进' }))).toBe(true)
    expect(
      isProcessItem(item({ id: 4, type: 'child_event', relatedTaskId: 1, content: '子任务事件' })),
    ).toBe(true)
    expect(isProcessItem(item({ id: 5, type: 'task_triggered', content: '提示：' }))).toBe(true)
    expect(isProcessItem(item({ id: 6, type: 'pull_request_merged', content: '变更已合并' }))).toBe(
      true,
    )
    expect(
      isProcessItem(
        item({
          id: 7,
          type: 'workflow_action',
          workflowAction: 'confirm',
          oldStage: 'discussing',
          newStage: 'developing',
          content: '批准实施：先做服务端',
        }),
      ),
    ).toBe(true)
    // 没有正文的流程动作保持现有单行。
    expect(isProcessItem(item({ id: 8, type: 'workflow_action', workflowAction: 'confirm' }))).toBe(
      false,
    )
  })
})

describe('过程项头部与类型标签', () => {
  const getAgentName = (agentId: number) => (agentId === 7 ? '产品架构师' : `智能体 ${agentId}`)

  it('头部回答「谁」', () => {
    expect(
      processEventHeader(
        item({ id: 1, type: 'comment', authorType: 'agent', authorId: 7, content: 'x' }),
        getAgentName,
      ),
    ).toBe('产品架构师')
    expect(
      processEventHeader(
        item({
          id: 2,
          type: 'comment',
          authorType: 'programToken',
          authorId: 3,
          authorDisplayName: '邮件轮询',
          content: 'x',
        }),
        getAgentName,
      ),
    ).toBe('邮件轮询')
    expect(
      processEventHeader(
        item({
          id: 3,
          type: 'workflow_action',
          authorType: 'agent',
          authorId: 7,
          workflowAction: 'confirm',
          content: 'x',
        }),
        getAgentName,
      ),
    ).toBe('产品架构师')
    expect(
      processEventHeader(item({ id: 4, type: 'auto_follow_up', content: 'x' }), getAgentName),
    ).toBe('系统')
    expect(
      processEventHeader(
        item({ id: 5, type: 'child_event', relatedTaskId: 1, content: 'x' }),
        getAgentName,
      ),
    ).toBe('系统')
  })

  it('标签按事件类型固定，不看正文', () => {
    expect(processEventTag(item({ id: 1, type: 'auto_follow_up', content: '请继续推进' }))).toBe(
      '自动跟进',
    )
    expect(
      processEventTag(item({ id: 2, type: 'child_event', relatedTaskId: 1, content: 'x' })),
    ).toBe('子任务')
    expect(processEventTag(item({ id: 3, type: 'task_triggered', content: '提示：' }))).toBe(
      '任务触发',
    )
    expect(
      processEventTag(item({ id: 4, type: 'pull_request_merged', content: '变更已合并' })),
    ).toBe('变更合并')
    expect(
      processEventTag(
        item({
          id: 5,
          type: 'comment',
          authorType: 'agent',
          workflowAction: 'accept',
          content: '审查通过。',
        }),
      ),
    ).toBe('审查通过')
    expect(
      processEventTag(
        item({
          id: 6,
          type: 'comment',
          authorType: 'agent',
          workflowAction: 'reject',
          content: '退回了提案：',
        }),
      ),
    ).toBe('审查不通过')
    expect(
      processEventTag(
        item({ id: 7, type: 'comment', authorType: 'agent', content: '普通过程评论' }),
      ),
    ).toBeUndefined()
    expect(
      processEventTag(
        item({ id: 8, type: 'comment', authorType: 'programToken', content: '邮件' }),
      ),
    ).toBe('程序')
    expect(
      processEventTag(
        item({ id: 9, type: 'workflow_action', workflowAction: 'confirm', content: '批准实施' }),
      ),
    ).toBe('确认')
  })
})

describe('过程项渲染', () => {
  it('两行：元数据行 + 正文行，正文去掉标签前缀，点整行展开', () => {
    const onExpandProcess = vi.fn()
    render(
      <MemoryRouter>
        <TaskDisplayItemContent
          item={item({
            id: 11,
            type: 'comment',
            authorType: 'agent',
            authorId: 7,
            workflowAction: 'accept',
            content:
              '审查通过。折叠态的文字颜色还是浅灰，和正文不一致；另外 160vh 与两行收起混在一起。',
          })}
          taskId={42}
          getAgentName={() => '产品架构师'}
          onMentionClick={vi.fn()}
          onRetry={vi.fn()}
          expanded={false}
          onToggleExpand={vi.fn()}
          processRow
          onExpandProcess={onExpandProcess}
          onPullRequestClick={vi.fn()}
          onPreviewRequest={vi.fn()}
        />
      </MemoryRouter>,
    )
    expect(screen.getByText('产品架构师')).toBeInTheDocument()
    expect(screen.getByText('审查通过')).toBeInTheDocument()
    // 正文不再重复标签词。
    expect(
      screen.getByText('折叠态的文字颜色还是浅灰，和正文不一致；另外 160vh 与两行收起混在一起。'),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '展开 产品架构师 的消息' }))
    expect(onExpandProcess).toHaveBeenCalledTimes(1)
  })

  it('跨任务 Agent 过程项在折叠行只展示来源，点标签仍然展开整行', () => {
    const onExpandProcess = vi.fn()
    render(
      <MemoryRouter>
        <TaskDisplayItemContent
          item={item({
            id: 12,
            type: 'comment',
            authorType: 'agent',
            authorId: 7,
            authorTaskId: 43,
            content: '来自另一个任务的过程消息',
          })}
          taskId={42}
          getAgentName={() => '产品架构师'}
          onMentionClick={vi.fn()}
          onRetry={vi.fn()}
          expanded={false}
          onToggleExpand={vi.fn()}
          processRow
          onExpandProcess={onExpandProcess}
          onPullRequestClick={vi.fn()}
          onPreviewRequest={vi.fn()}
        />
      </MemoryRouter>,
    )
    // 折叠行不提供二级动作：标签是纯展示，点它仍然展开整行。
    expect(screen.queryByRole('button', { name: /未知代码库#43/ })).toBeNull()
    const tag = screen.getByTitle('未知代码库#43')
    expect(tag).toBeInTheDocument()
    // 不可点的展示不能长得和可点按钮一样：没有蓝胶囊底色与可点反馈。
    expect(tag.tagName).toBe('SPAN')
    expect(tag).toHaveClass('text-slate-400')
    expect(tag.className).not.toContain('bg-blue-50')
    expect(tag.className).not.toContain('hover:')
    fireEvent.click(tag)
    expect(onExpandProcess).toHaveBeenCalledTimes(1)
  })

  it('同任务 Agent 过程项不显示来源标签', () => {
    render(
      <MemoryRouter>
        <TaskDisplayItemContent
          item={item({
            id: 13,
            type: 'comment',
            authorType: 'agent',
            authorId: 7,
            authorTaskId: 42,
            content: '当前任务的过程消息',
          })}
          taskId={42}
          getAgentName={() => '产品架构师'}
          onMentionClick={vi.fn()}
          onRetry={vi.fn()}
          expanded={false}
          onToggleExpand={vi.fn()}
          processRow
          onExpandProcess={vi.fn()}
          onPullRequestClick={vi.fn()}
          onPreviewRequest={vi.fn()}
        />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('button', { name: /未知代码库#42/ })).toBeNull()
  })
})

describe('高度预估', () => {
  it('过程项按两行固定高度，完整项按内容预估', () => {
    const items = [
      item({ id: 1, type: 'comment', authorType: 'agent', content: '过程' }),
      item({ id: 2, type: 'comment', authorType: 'user', content: '我的话' }),
    ]
    const heights = estimateTaskDisplayItems(items, undefined, (it) => isProcessItem(it))
    expect(heights[0]).toBe(PROCESS_ROW_HEIGHT + 8)
    expect(heights[1]).toBeGreaterThan(PROCESS_ROW_HEIGHT + 8)
  })
})

describe('buildTaskDisplayItems', () => {
  it('保留评论、过滤轻回复、派生 reviewed', () => {
    const items = buildTaskDisplayItems([
      { ...BASE, id: 1, type: 'comment', authorType: 'agent', content: '提案' },
      {
        ...BASE,
        id: 2,
        type: 'reaction',
        authorType: 'agent',
        authorId: 7,
        content: '',
        reactionToEventId: 1,
        workflowAction: 'accept',
      },
    ])
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ id: 1, reviewed: true })
  })
})
