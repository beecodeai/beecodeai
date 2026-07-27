import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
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

function renderEvent(event: TaskEvent) {
  return render(
    <SystemEventCard
      event={event}
      getAgentName={(agentId) => agentId}
      getStageName={(stage) => stage}
    />,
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
    expect(screen.getByText('2026-01-02 03:04:05')).toBeInTheDocument()
  })

  it.each([
    [{ ...baseEvent, type: 'task_created' as const, title: 'Task', repo_id: 'repo' }],
    [{ ...baseEvent, type: 'comment' as const, content: 'Comment' }],
  ])('does not duplicate %s events already rendered elsewhere', (event) => {
    const { container } = renderEvent(event)

    expect(container).toBeEmptyDOMElement()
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
