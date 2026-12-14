import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskDetailRecurring } from '@/components/tasks/task-detail-recurring.js'
import { draftToRrule } from '@/lib/rrule-draft.js'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import type { AgentConfig } from '@/services/agent-store.js'

const mocks = vi.hoisted(() => ({
  updateTask: vi.fn(),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}))

vi.mock('sonner', () => ({ toast: mocks.toast }))
vi.mock('@/services/task-store', () => ({
  useTaskStore: (selector: (state: unknown) => unknown) =>
    selector({ updateTask: mocks.updateTask }),
}))

const AGENTS = [{ id: 1, name: '智能体一' }] as unknown as AgentConfig[]

function task(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    id: 5,
    repoId: 1,
    teamId: 1,
    title: '任务标题',
    description: '任务描述',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 1,
    parentTaskId: null,
    parentTitle: null,
    relatedIds: [],
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    isRecurring: false,
    pinnedAt: null,
    ownerUserId: 1,
    watching: false,
    recurrenceRule: null,
    dtstart: null,
    timezone: 'Asia/Shanghai',
    nextRunAt: null,
    lastTriggeredAt: null,
    recurringAgentIds: [],
    ...overrides,
  }
}

/** 模拟 store：updateTask 成功后把新字段合并回任务（真实 store 由服务端响应合并）。 */
function Harness({ initial }: { initial: TaskConfig }) {
  const [current, setCurrent] = useState(initial)
  // 真实 store 用服务端响应合并任务；这里用同样的语义驱动 props 变化。
  useEffect(() => {
    mocks.updateTask.mockImplementation(async (_id: number, updates: Partial<TaskConfig>) => {
      setCurrent((prev) => ({ ...prev, ...updates }))
    })
  }, [])
  return <TaskDetailRecurring task={current} agents={AGENTS} isPending />
}

const DAILY_9 = draftToRrule(
  {
    kind: 'daily',
    interval: 1,
    time: { hour: 9, minute: 0 },
    end: { kind: 'never' },
  },
  'Asia/Shanghai',
)
const DAILY_10 = draftToRrule(
  {
    kind: 'daily',
    interval: 1,
    time: { hour: 10, minute: 0 },
    end: { kind: 'never' },
  },
  'Asia/Shanghai',
)

describe('TaskDetailRecurring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('保存重复设置后，详情行的摘要立即显示最新设置', async () => {
    render(<Harness initial={task({ isRecurring: true, recurringAgentIds: [1] })} />)

    const row = screen.getByText('重复设置').closest('button')!
    expect(within(row).getByText('手动触发')).toBeInTheDocument()

    fireEvent.click(row)
    const sheet = await screen.findByRole('dialog', { name: '重复设置' })
    fireEvent.click(within(sheet).getByRole('button', { name: '定时触发' }))
    fireEvent.click(within(sheet).getByRole('button', { name: '确认' }))

    await waitFor(() => expect(mocks.updateTask).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(within(row).getByText('每小时')).toBeInTheDocument())
    expect(within(row).queryByText('手动触发')).toBeNull()
  })

  it('任务数据变化后（例如从别处修改），详情行摘要跟着更新', async () => {
    const { rerender } = render(
      <TaskDetailRecurring
        task={task({
          isRecurring: true,
          recurrenceRule: DAILY_9.recurrenceRule,
          dtstart: DAILY_9.dtstart,
          recurringAgentIds: [1],
        })}
        agents={AGENTS}
        isPending
      />,
    )
    const row = screen.getByText('重复设置').closest('button')!
    expect(within(row).getByText('每天 09:00')).toBeInTheDocument()

    rerender(
      <TaskDetailRecurring
        task={task({
          isRecurring: true,
          recurrenceRule: DAILY_10.recurrenceRule,
          dtstart: DAILY_10.dtstart,
          recurringAgentIds: [1],
        })}
        agents={AGENTS}
        isPending
      />,
    )

    expect(within(row).getByText('每天 10:00')).toBeInTheDocument()
    expect(within(row).queryByText('每天 09:00')).toBeNull()
  })
})
