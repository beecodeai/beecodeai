import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import { runWithJsonResponse, testContext } from './run-cli-test-helpers'

describe('task human output', () => {
  it('task get 输出字段名投影（含成员与角色归属）', async () => {
    const { result } = await runWithJsonResponse(['task', 'get', '--id', '9'], {
      id: 9,
      repoId: 2,
      title: '测试任务',
      agentIds: [11],
      pausedAgentIds: [12],
      executorAgentId: 11,
      reviewerAgentId: 12,
    })

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded).toMatchObject({
      id: 9,
      repoId: 2,
      title: '测试任务',
      agentIds: [11],
      pausedAgentIds: [12],
      executorAgentId: 11,
      reviewerAgentId: 12,
    })
    // 不再有手拼的成员表头
    expect(result.stdout).not.toContain('AgentID')
  })

  it('空成员投影为 API 原值空数组', async () => {
    const { result } = await runWithJsonResponse(['task', 'get', '--id', '9'], {
      id: 9,
      agentIds: [],
      pausedAgentIds: [],
    })

    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded.agentIds).toEqual([])
    expect(decoded.pausedAgentIds).toEqual([])
  })

  it('task events 默认输出把 createdAt 归一为 ISO，--json 仍是 epoch ms', async () => {
    const event = {
      id: 1,
      type: 'comment',
      taskId: 9,
      authorType: 'agent',
      createdAt: 1756512345678,
      content: 'hi',
    }
    const { result } = await runWithJsonResponse(['task', 'events', '--id', '9'], {
      items: [event],
    })

    const decoded = decode(result.stdout.trim()) as { items: Array<{ createdAt: string }> }
    expect(decoded.items[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    const json = await runWithJsonResponse(['--json', 'task', 'events', '--id', '9'], {
      items: [event],
    })
    const parsed = JSON.parse(json.result.stdout) as { items: Array<{ createdAt: number }> }
    expect(parsed.items[0]?.createdAt).toBe(1756512345678)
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
    expect(requests[0].body).toEqual({
      taskId: 9,
      afterEventId: 11,
      throughEventId: 34,
      limit: 100,
    })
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

  it('aggregates a multi-page from/to range fetch instead of stopping at one page', async () => {
    // 120 条事件的区间回取：Server 每页 100 条，hasMore=true 时 CLI 必须继续翻页
    // 到 to-id 覆盖为止，不得静默只给一页。
    const event = (id: number) => ({ id, taskId: 9, type: 'comment' })
    const requests: Array<Record<string, unknown>> = []
    const result = await runCli({
      argv: ['task', 'events', '--id', '9', '--from-id', '1', '--to-id', '120', '--json'],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: '/workdir',
      fetch: async (input, init) => {
        const request = new Request(input, init)
        const body = (await request.json()) as Record<string, unknown>
        requests.push(body)
        const after = body.afterEventId as number
        const through = body.throughEventId as number
        const items = Array.from(
          { length: Math.min(100, Math.max(0, through - after)) },
          (_, index) => event(after + index + 1),
        )
        const hasMore = after + items.length < through
        return Response.json({
          items,
          hasMore,
          nextAfterEventId: items.at(-1)?.id ?? after,
        })
      },
    })

    expect(result.exitCode).toBe(0)
    // 两页：1-100 + 101-120，聚合后完整区间不得截断
    expect(requests).toHaveLength(2)
    const parsed = JSON.parse(result.stdout) as { items: Array<{ id: number }> }
    expect(parsed.items).toHaveLength(120)
    expect(parsed.items[0]?.id).toBe(1)
    expect(parsed.items.at(-1)?.id).toBe(120)
  })
})
