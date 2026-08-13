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
  id: 'repo_123',
  repo_id: 'repo',
  title: '任务',
  status: 'open',
  workflow_stage: 'developing',
  privileged_mode: false,
  agent_ids: ['code1', 'example'],
  paused_agent_ids: ['review1'],
  executor_agent_id: 'code1',
  reviewer_agent_id: 'code1',
  last_event_id: 12,
  created_at: 1,
  updated_at: 2,
  closed_at: null,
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
    const lines = await runTaskCommand(['get', '--id', task.id])

    expect(lines).toContain('AgentID  状态  角色')
    expect(lines).toContain('code1    在岗  执行者+审查者')
    expect(lines).toContain('example   在岗  -')
    expect(lines).toContain('review1  待命  -')
    expect(lines.some((line) => line.startsWith('Agent   '))).toBe(false)
  })

  it('task update-agents 复用同一份 Agent 列表输出', async () => {
    setTestSessionContext({ agentId: 'example', taskId: 'repo_current' })
    const lines = await runTaskCommand(['update-agents', '--id', task.id, '--pause', 'example'])

    expect(lines).toContain('AgentID  状态  角色')
    expect(lines).toContain('code1    在岗  执行者+审查者')
  })

  it('task list 每个任务一行并显示在岗和待命数量', async () => {
    mockServerApiCall.mockResolvedValue([task])

    const lines = await runTaskCommand(['list'])

    expect(lines).toContain('ID        TITLE  STATUS  WORKFLOW    ACTIVE  PAUSED  UPDATED')
    expect(lines.find((line) => line.startsWith('repo_123'))).toMatch(
      /^repo_123\s+任务\s+open\s+developing\s+2\s+1\s+/,
    )
    expect(lines.some((line) => line.includes('code1'))).toBe(false)
  })

  it('task get 没有成员时在 Agent 表中明确显示无成员', async () => {
    mockServerApiCall.mockResolvedValue({
      ...task,
      agent_ids: [],
      paused_agent_ids: [],
      executor_agent_id: null,
      reviewer_agent_id: null,
    })

    const lines = await runTaskCommand(['get', '--id', task.id])

    expect(lines).toContain('AgentID  状态  角色')
    expect(lines).toContain('(无成员)')
  })

  it('task get 将角色指向非成员的损坏快照显示为数据异常', async () => {
    mockServerApiCall.mockResolvedValue({
      ...task,
      executor_agent_id: 'ghost',
      reviewer_agent_id: 'ghost',
    })

    const lines = await runTaskCommand(['get', '--id', task.id])

    expect(lines).toContain('ghost    异常（非成员）  执行者+审查者')
  })
})
