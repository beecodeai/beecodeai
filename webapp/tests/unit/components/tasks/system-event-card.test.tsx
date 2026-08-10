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
  task_id: 'repo_1',
  author_id: null,
  author_type: 'system' as const,
  created_at: timestamp,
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
  it.each([
    [
      {
        ...baseEvent,
        type: 'agents_updated' as const,
        added: ['agent-1'],
        paused: [],
        removed: [],
      },
      '分配了 Agent: agent-1',
    ],
    [
      {
        ...baseEvent,
        type: 'stage_changed' as const,
        old_stage: 'developing',
        new_stage: 'reviewing',
      },
      '阶段从「developing」变为「reviewing」',
    ],
    [
      {
        ...baseEvent,
        type: 'workflow_action' as const,
        workflow_action: 'approve-proposal' as const,
        old_stage: 'proposed' as const,
        new_stage: 'developing' as const,
        content: '同意实施',
      },
      '批准实施：提案 → 实施',
    ],
    [{ ...baseEvent, type: 'task_closed' as const }, '关闭了任务'],
    [{ ...baseEvent, type: 'task_reopened' as const }, '重新打开了任务'],
    [
      { ...baseEvent, type: 'tasks_linked' as const, related_task_id: 'repo_2' },
      '关联了 Task #repo_2',
    ],
    [{ ...baseEvent, type: 'task_triggered' as const }, '触发了任务'],
  ])('renders %s events in the task timeline', (event, text) => {
    renderEvent(event)

    expect(screen.getByText(text)).toBeInTheDocument()
    expect(screen.getAllByText('2026-01-02 03:04:05').length).toBeGreaterThan(0)
  })

  it.each([
    [{ ...baseEvent, type: 'task_created' as const, title: 'Task', repo_id: 'repo' }],
    [{ ...baseEvent, type: 'comment' as const, content: 'Comment' }],
  ])('does not duplicate %s events already rendered elsewhere', (event) => {
    const { container } = renderEvent(event)

    expect(container).toBeEmptyDOMElement()
  })

  it.each([
    [
      'workflow action',
      {
        ...baseEvent,
        type: 'workflow_action' as const,
        workflow_action: 'request-review' as const,
        old_stage: 'developing' as const,
        new_stage: 'reviewing' as const,
        content: '![成果截图](http://example.com/result.png)',
      },
    ],
    [
      'stage change',
      {
        ...baseEvent,
        type: 'stage_changed' as const,
        old_stage: 'developing',
        new_stage: 'reviewing',
        content: '![阶段截图](http://example.com/stage.png)',
      },
    ],
  ])('delegates image previews from %s content to the task host', (_label, event) => {
    const onPreviewRequest = vi.fn()
    renderEvent(event, { onPreviewRequest })

    fireEvent.click(screen.getByRole('button', { name: /截图/ }))

    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'image',
      url: expect.stringMatching(/^http:\/\/example\.com\/(result|stage)\.png$/),
      alt: expect.stringMatching(/截图$/),
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps agent mentions interactive in workflow content', () => {
    const onMentionClick = vi.fn()
    renderEvent(
      {
        ...baseEvent,
        type: 'workflow_action',
        workflow_action: 'approve-proposal',
        old_stage: 'proposed',
        new_stage: 'developing',
        content: '[@example](mention://agent/example) 请审查，[@code1](mention://agent/code1) 请修改',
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

  it('renders markdown content carried by a non-whitelisted system event', () => {
    const event = {
      ...baseEvent,
      type: 'agents_updated',
      changes: [{ action: 'assign_agent', agent_id: 'alpha' }],
      content: '## 分工说明\n\n- 负责前端',
    } as TaskEvent

    renderEvent(event)

    expect(screen.getByRole('heading', { name: '分工说明' })).toBeInTheDocument()
    expect(screen.getByRole('list')).toHaveTextContent('负责前端')
  })

  it('renders an empty workflow action without a comment bubble', () => {
    const { container } = renderEvent({
      ...baseEvent,
      type: 'workflow_action',
      workflow_action: 'approve-proposal',
      old_stage: 'proposed',
      new_stage: 'developing',
      content: '',
    })

    expect(screen.getByText('批准实施：提案 → 实施')).toBeInTheDocument()
    expect(container.querySelector('.markdown-body')).not.toBeInTheDocument()
  })

  it('renders workflow comment content without action buttons', () => {
    renderEvent({
      ...baseEvent,
      type: 'workflow_action',
      workflow_action: 'accept',
      old_stage: 'acceptance',
      new_stage: 'done',
      content: '验收通过，结果符合要求',
    })

    expect(screen.getByText('验收通过，结果符合要求')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /验收|退回/ })).not.toBeInTheDocument()
  })

  it.each([
    [{ action: 'assign_agent' as const, agent_id: 'alpha' }, '分配了 Agent: alpha'],
    [
      {
        action: 'pause_agent' as const,
        agent_id: 'alpha',
        from_status: 'active' as const,
        to_status: 'paused' as const,
      },
      'alpha 待命',
    ],
    [
      {
        action: 'resume_agent' as const,
        agent_id: 'alpha',
        from_status: 'paused' as const,
        to_status: 'active' as const,
      },
      'alpha 恢复',
    ],
    [
      { action: 'remove_agent' as const, agent_id: 'alpha', from_status: 'active' as const },
      '移除了 Agent: alpha',
    ],
    [
      {
        action: 'assign_role' as const,
        role: 'executor' as const,
        from_agent_id: 'alpha',
        to_agent_id: 'beta',
      },
      '执行者 → beta',
    ],
    [
      {
        action: 'assign_role' as const,
        role: 'reviewer' as const,
        from_agent_id: 'alpha',
        to_agent_id: 'beta',
      },
      '审查者 → beta',
    ],
    [
      {
        action: 'assign_role' as const,
        role: 'executor' as const,
        from_agent_id: 'alpha',
        to_agent_id: null,
      },
      '执行者 → 未设置',
    ],
  ])('renders canonical agent change %s', (change, text) => {
    renderEvent({ ...baseEvent, type: 'agents_updated', changes: [change] } as TaskEvent)
    expect(screen.getByText(text)).toBeInTheDocument()
  })
})
