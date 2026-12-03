import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import type { MentionInfo } from '@/components/markdown/markdown-renderer'
import { SystemEventCard } from '@/components/tasks/system-event-card'
import type { TaskEvent } from '@/lib/schemas/task-events'

const timestamp = new Date(2026, 0, 2, 3, 4, 5).getTime()
const baseEvent = {
  id: 1,
  taskId: 'repo_1',
  authorId: null,
  authorType: 'system' as const,
  createdAt: timestamp,
}

interface RenderEventOptions {
  onMentionClick?: (mention: MentionInfo) => void
  onPreviewRequest?: AttachmentPreviewRequestHandler
}

function renderEvent(event: TaskEvent, options: RenderEventOptions = {}) {
  return render(
    <MemoryRouter>
      <SystemEventCard
        event={event}
        getAgentName={(agentId) => agentId}
        getStageName={(stage) => stage}
        onMentionClick={options.onMentionClick}
        onPreviewRequest={options.onPreviewRequest}
      />
    </MemoryRouter>,
  )
}

describe('SystemEventCard', () => {
  it('提交流程动作时只显示动作名，不显示假的阶段迁移', () => {
    renderEvent({
      ...baseEvent,
      type: 'workflow_action',
      workflowAction: 'confirm',
      oldStage: 'discussing',
      newStage: 'discussing',
      content: '',
      optimisticStatus: 'pending',
    } as TaskEvent)

    expect(screen.getByText('批准实施…')).toBeInTheDocument()
    expect(screen.queryByText('批准实施：讨论 → 讨论')).not.toBeInTheDocument()
  })

  it.each([
    [
      {
        ...baseEvent,
        type: 'agents_updated' as const,
        changes: [{ action: 'assign_agent' as const, agentId: 'agent-1' }],
      },
      '分配了智能体：agent-1',
    ],
    [
      {
        ...baseEvent,
        type: 'workflow_action' as const,
        workflowAction: 'confirm' as const,
        oldStage: 'discussing' as const,
        newStage: 'developing' as const,
        content: '同意实施',
      },
      '批准实施：讨论 → 实施',
    ],
    [{ ...baseEvent, type: 'task_closed' as const }, '关闭了任务'],
    [{ ...baseEvent, type: 'task_reopened' as const }, '重新打开了任务'],
    [
      { ...baseEvent, type: 'tasks_linked' as const, relatedTaskId: 'repo_2' },
      '关联了任务 未知代码库#repo_2',
    ],
    [{ ...baseEvent, type: 'task_triggered' as const }, '触发了任务'],
  ])('renders %s events in the task timeline', (event, text) => {
    renderEvent(event)

    expect(screen.getByText(text)).toBeInTheDocument()
    expect(screen.getAllByText('2026-01-02 03:04:05').length).toBeGreaterThan(0)
  })

  it('task_triggered 显示跟进正文和成员变更摘要', () => {
    renderEvent({
      ...baseEvent,
      authorType: 'user',
      authorId: 7,
      type: 'task_triggered',
      content:
        '提示：先检查[上一任务实例](mention://task/2)的遗留事项，纳入当前任务一并处理；需要负责人决定的，在本任务重新呈报；',
      agentChanges: [{ action: 'assign_agent', agentId: 'agent-1' }],
    } as TaskEvent)

    expect(screen.getByText('触发了任务')).toBeInTheDocument()
    expect(screen.getByText(/分配了智能体：.*agent-1/)).toBeInTheDocument()
    expect(screen.getByText('上一任务实例')).toBeInTheDocument()
    expect(screen.getByText(/纳入当前任务一并处理/)).toBeInTheDocument()
    // 触发人是 user，但提示正文是系统消息，不能显示成“我”/右对齐。
    expect(screen.getByText('系统')).toBeInTheDocument()
    expect(screen.queryByText('我')).not.toBeInTheDocument()
  })

  it.each([
    [{ ...baseEvent, type: 'task_created' as const }],
    [{ ...baseEvent, type: 'comment' as const, content: 'Comment' }],
    [{ ...baseEvent, type: 'auto_follow_up' as const, content: '请继续推进任务' }],
    [
      {
        ...baseEvent,
        type: 'child_event' as const,
        relatedTaskId: 'repo_2',
        workflowAction: 'request-review' as const,
        oldStage: 'developing' as const,
        newStage: 'reviewing' as const,
        content: '子任务提交成果',
      },
    ],
  ])('does not duplicate %s events already rendered elsewhere', (event) => {
    const { container } = renderEvent(event)

    expect(container).toBeEmptyDOMElement()
  })

  it('delegates image previews from workflow content to the task host', () => {
    const onPreviewRequest = vi.fn()
    renderEvent(
      {
        ...baseEvent,
        type: 'workflow_action',
        workflowAction: 'confirm',
        oldStage: 'developing',
        newStage: 'developing',
        content: '![成果截图](http://example.com/result.png)',
      },
      { onPreviewRequest },
    )

    fireEvent.click(screen.getByRole('button', { name: '成果截图' }))

    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'image',
      url: 'http://example.com/result.png',
      alt: '成果截图',
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps agent mentions interactive in workflow content', () => {
    const onMentionClick = vi.fn()
    renderEvent(
      {
        ...baseEvent,
        type: 'workflow_action',
        workflowAction: 'confirm',
        oldStage: 'discussing',
        newStage: 'developing',
        content:
          '[@example](mention://agent/example) 请审查，[@code1](mention://agent/code1) 请修改',
      },
      { onMentionClick },
    )

    const exampleMention = screen.getByRole('link', { name: '@example' })
    const code1Mention = screen.getByRole('link', { name: '@code1' })
    fireEvent.click(exampleMention)
    fireEvent.click(code1Mention)

    expect(onMentionClick).toHaveBeenNthCalledWith(1, { type: 'agent', id: 'example' })
    expect(onMentionClick).toHaveBeenNthCalledWith(2, { type: 'agent', id: 'code1' })
  })

  it('renders canonical pull request merged Markdown content', () => {
    renderEvent({
      ...baseEvent,
      type: 'pull_request_merged',
      content: '[PR #42](https://github.com/acme/app/pull/42) 已合并',
    })

    // 正文已以「已合并」开头，不再叠一行居中的「变更已合并」，避免同一句话出现两次。
    expect(screen.queryByText('变更已合并')).not.toBeInTheDocument()
    expect(screen.getByText('已合并')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'PR #42' })).toHaveAttribute(
      'href',
      'https://github.com/acme/app/pull/42',
    )
  })

  it('renders an empty workflow action without a comment bubble', () => {
    const { container } = renderEvent({
      ...baseEvent,
      type: 'workflow_action',
      workflowAction: 'confirm',
      oldStage: 'discussing',
      newStage: 'developing',
      content: '',
    })

    expect(screen.getByText('批准实施：讨论 → 实施')).toBeInTheDocument()
    expect(container.querySelector('.markdown-body')).not.toBeInTheDocument()
  })

  it('renders workflow comment content without action buttons', () => {
    renderEvent({
      ...baseEvent,
      type: 'workflow_action',
      workflowAction: 'confirm',
      oldStage: 'acceptance',
      newStage: 'done',
      content: '验收通过，结果符合要求',
    })

    expect(screen.getByText('验收通过，结果符合要求')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /验收|退回/ })).not.toBeInTheDocument()
  })

  it('shows the resolved Agent name above workflow comment content', () => {
    render(
      <MemoryRouter>
        <SystemEventCard
          event={{
            ...baseEvent,
            authorId: 7,
            authorType: 'agent',
            type: 'workflow_action',
            workflowAction: 'confirm',
            oldStage: 'developing',
            newStage: 'developing',
            content: '请审查本次改动',
          }}
          getAgentName={() => '代码审查 Agent'}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('代码审查 Agent')).toBeInTheDocument()
  })

  it.each([
    [{ action: 'assign_agent' as const, agentId: 'alpha' }, '分配了智能体：alpha'],
    [
      {
        action: 'pause_agent' as const,
        agentId: 'alpha',
        fromStatus: 'active' as const,
        toStatus: 'paused' as const,
      },
      'alpha 已停用',
    ],
    [
      {
        action: 'resume_agent' as const,
        agentId: 'alpha',
        fromStatus: 'paused' as const,
        toStatus: 'active' as const,
      },
      'alpha 恢复',
    ],
    [
      { action: 'remove_agent' as const, agentId: 'alpha', fromStatus: 'active' as const },
      '移除了智能体：alpha',
    ],
    [
      {
        action: 'assign_role' as const,
        role: 'executor' as const,
        fromAgentId: 'alpha',
        toAgentId: 'beta',
      },
      '执行者 → beta',
    ],
    [
      {
        action: 'assign_role' as const,
        role: 'reviewer' as const,
        fromAgentId: 'alpha',
        toAgentId: 'beta',
      },
      '审查者 → beta',
    ],
    [
      {
        action: 'assign_role' as const,
        role: 'executor' as const,
        fromAgentId: 'alpha',
        toAgentId: null,
      },
      '执行者 → 未设置',
    ],
  ])('renders canonical agent change %s', (change, text) => {
    renderEvent({ ...baseEvent, type: 'agents_updated', changes: [change] } as TaskEvent)
    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it('labels owner reject by the old stage as 退回实施', () => {
    renderEvent({
      ...baseEvent,
      type: 'workflow_action',
      workflowAction: 'reject',
      oldStage: 'acceptance',
      newStage: 'developing',
      content: '',
    })
    expect(screen.getByText('退回实施：验收 → 实施')).toBeInTheDocument()
  })

  it('labels acceptance confirm as 验收通过', () => {
    renderEvent({
      ...baseEvent,
      type: 'workflow_action',
      workflowAction: 'confirm',
      oldStage: 'acceptance',
      newStage: 'done',
      content: '',
    })
    expect(screen.getByText('验收通过：验收 → 完成')).toBeInTheDocument()
  })
})
