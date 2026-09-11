import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

describe('task human output', () => {
  it('renders task members through the invocation writer', async () => {
    const { result } = await runWithJsonResponse(['task', 'get', '--id', '9'], {
      id: 9,
      repoId: 2,
      title: '测试任务',
      agentIds: [11],
      pausedAgentIds: [12],
      executorAgentId: 11,
      reviewerAgentId: 12,
    })

    expect(result.stdout).toContain('AgentID')
    expect(result.stdout).toContain('执行者')
    expect(result.stdout).toContain('审查者')
  })

  it('renders explicit empty members without touching console', async () => {
    const { result } = await runWithJsonResponse(['task', 'get', '--id', '9'], {
      id: 9,
      agentIds: [],
      pausedAgentIds: [],
    })

    expect(result.stdout).toContain('(无成员)')
  })

  it('explains that Repo reset abandons Sessions but deletes local execution data', async () => {
    const { result } = await runWithJsonResponse(
      ['task', 'change-repo', '--id', '9', '--target-repo-id', '2'],
      { task: { id: 9, repoId: 1 }, resetRequired: true },
    )

    expect(result.stdout).toContain('将现有 Session 标记为废弃')
    expect(result.stdout).toContain('删除消息及 managed workdir')
    expect(result.stdout).not.toContain('删除 Session')
  })

  it('requests an inclusive event ID range without the legacy cursor option', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'events', '--id', '9', '--from-id', '12', '--to-id', '34'],
      { items: [] },
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].body).toEqual({ taskId: 9, afterEventId: 11, throughEventId: 34 })
  })

  it.each([
    [['task', 'events', '--id', '9', '--after-id', '11'], "unknown option '--after-id'"],
    [['task', 'events', '--id', '9', '--from-id', '12x'], 'ID 必须是正整数'],
    [
      ['task', 'events', '--id', '9', '--from-id', '34', '--to-id', '12'],
      '--to-id 不能小于 --from-id',
    ],
  ] as const)('rejects an invalid event range before HTTP', async (argv, message) => {
    const { result, requests } = await runWithJsonResponse([...argv], { items: [] })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(message)
    expect(requests).toEqual([])
  })
})
