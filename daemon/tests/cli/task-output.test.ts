import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearTestSessionContext, setTestSessionContext } from '../helpers/session-context'

const { mockServerApiCall } = vi.hoisted(() => ({
  mockServerApiCall: vi.fn(),
}))

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return { ...actual, serverApiCall: mockServerApiCall }
})

import { Command } from 'commander'
import { registerTaskCommands } from '../../src/cli/commands/task.js'

const task = {
  id: 123,
  repoId: 'repo',
  title: '任务',
  status: 'open',
  workflowStage: 'developing',
  privilegedMode: false,
  agentIds: ['code1', 'example'],
  pausedAgentIds: ['review1'],
  executorAgentId: 'code1',
  reviewerAgentId: 'code1',
  lastEventId: 12,
  createdAt: 1,
  updatedAt: 2,
  closedAt: null,
}

describe('task CLI human output', () => {
  beforeEach(() => {
    mockServerApiCall.mockReset()
    mockServerApiCall.mockResolvedValue(task)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    clearTestSessionContext()
    vi.restoreAllMocks()
  })

  async function runTaskCommand(args: string[]): Promise<string[]> {
    const program = new Command()
    registerTaskCommands(program)
    await program.parseAsync(['node', 'test', 'task', ...args])
    return vi.mocked(console.log).mock.calls.map(([line]) => String(line).trimEnd())
  }

  it('task get 每行展示一个 Agent 的状态和职责', async () => {
    const lines = await runTaskCommand(['get', '--id', String(task.id)])

    expect(lines).toContain('AgentID  状态  角色')
    expect(lines).toContain('code1    在岗  执行者+审查者')
    expect(lines).toContain('example   在岗  -')
    expect(lines).toContain('review1  待命  -')
    expect(lines.some((line) => line.startsWith('Agent   '))).toBe(false)
  })

  it('task update-agents 复用同一份 Agent 列表输出', async () => {
    setTestSessionContext({ agentId: 'example', taskId: 1010 })
    const lines = await runTaskCommand([
      'update-agents',
      '--id',
      String(task.id),
      '--pause',
      'example',
    ])

    expect(lines).toContain('AgentID  状态  角色')
    expect(lines).toContain('code1    在岗  执行者+审查者')
  })

  it('task list 每个任务一行并显示在岗和待命数量', async () => {
    mockServerApiCall.mockResolvedValue({ items: [task] })

    const lines = await runTaskCommand(['list'])

    expect(lines[0]).toMatch(/^ID\s+TITLE\s+STATUS\s+WORKFLOW\s+ACTIVE\s+PAUSED\s+UPDATED$/)
    expect(lines.find((line) => line.startsWith('#123'))).toMatch(
      /^#123\s+任务\s+open\s+developing\s+2\s+1\s+/,
    )
    expect(lines.some((line) => line.includes('code1'))).toBe(false)
  })

  it('task get 没有成员时在 Agent 表中明确显示无成员', async () => {
    mockServerApiCall.mockResolvedValue({
      ...task,
      agentIds: [],
      pausedAgentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
    })

    const lines = await runTaskCommand(['get', '--id', String(task.id)])

    expect(lines).toContain('AgentID  状态  角色')
    expect(lines).toContain('(无成员)')
  })

  it('task get 将角色指向非成员的损坏快照显示为数据异常', async () => {
    mockServerApiCall.mockResolvedValue({
      ...task,
      executorAgentId: 'ghost',
      reviewerAgentId: 'ghost',
    })

    const lines = await runTaskCommand(['get', '--id', String(task.id)])

    expect(lines).toContain('ghost    异常（非成员）  执行者+审查者')
  })
})
