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
})
