import { decode } from '@toon-format/toon'
import { describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import { runWithJsonResponse, testContext } from './run-cli-test-helpers'

describe('task human output', () => {
  it('task get 输出业务视图（成员/状态/角色/名称）', async () => {
    const { result } = await runWithJsonResponse(['task', 'get', '--id', '9'], {
      id: 9,
      repoId: 2,
      title: '测试任务',
      parentTaskId: 5,
      agentIds: [11],
      pausedAgentIds: [12],
      executorAgentId: 11,
      reviewerAgentId: 12,
      agents: [
        { id: 11, name: 'Agent A', status: 'active', roles: ['executor'] },
        { id: 12, name: 'Agent B', status: 'paused', roles: ['reviewer'] },
      ],
    })

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded).toMatchObject({
      id: 9,
      repoId: 2,
      title: '测试任务',
      parentTaskId: 5,
      agents: [
        { id: 11, name: 'Agent A', status: 'active', roles: ['executor'] },
        { id: 12, name: 'Agent B', status: 'paused', roles: ['reviewer'] },
      ],
    })
    expect(decoded).not.toHaveProperty('agentIds')
    expect(decoded).not.toHaveProperty('pausedAgentIds')
    expect(decoded).not.toHaveProperty('executorAgentId')
    expect(decoded).not.toHaveProperty('reviewerAgentId')
    // 不再有手拼的成员表头
    expect(result.stdout).not.toContain('AgentID')
  })

  it('空成员投影为空 agents 数组', async () => {
    const { result } = await runWithJsonResponse(['task', 'get', '--id', '9'], {
      id: 9,
      agents: [],
    })

    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded.agents).toEqual([])
    expect(decoded).not.toHaveProperty('agentIds')
    expect(decoded).not.toHaveProperty('pausedAgentIds')
  })

  it('task get 默认 TOON 与 --json 是同一个 37 字段视图', async () => {
    const fixture = {
      id: 9,
      title: 'Test',
      status: 'open',
      workflowStage: 'discussing',
      description: '任务描述',
      repoId: 2,
      repoName: 'Repo',
      teamId: 1,
      teamName: 'Team',
      parentTaskId: null,
      parentTitle: null,
      childTasks: [],
      relatedTasks: [],
      sourceTaskId: null,
      sourceEventId: null,
      ownerUserId: 1,
      ownerDisplayName: 'Owner',
      pinnedAt: 1756512345678,
      watching: true,
      createdByUserId: 1,
      creatorDisplayName: 'Creator',
      agents: [{ id: 11, name: 'Agent A', status: 'active', roles: ['executor', 'reviewer'] }],
      privilegedMode: false,
      autoFollowUpEnabled: false,
      credentials: [{ id: 3, name: 'Credential A' }],
      referencedRepos: [{ id: 4, name: 'Referenced Repo' }],
      isRecurring: false,
      recurringSeriesId: null,
      recurrenceRule: null,
      dtstart: null,
      recurringAgents: [],
      nextRunAt: null,
      createdAt: 1756512345678,
      updatedAt: 1756512345678,
      closedAt: null,
      lastEventId: 7,
      createdEventId: 1,
      // API 仍有、但 CLI 视图不选：
      agentIds: [11],
      pausedAgentIds: [],
      executorAgentId: 11,
      reviewerAgentId: 11,
      credentialIds: [3],
      referencedRepoIds: [4],
      relatedIds: [],
    }

    const toon = await runWithJsonResponse(['task', 'get', '--id', '9'], fixture)
    const json = await runWithJsonResponse(['--json', 'task', 'get', '--id', '9'], fixture)
    const toonView = decode(toon.result.stdout.trim()) as Record<string, unknown>
    const jsonView = JSON.parse(json.result.stdout) as Record<string, unknown>

    expect(Object.keys(toonView).sort()).toEqual(Object.keys(jsonView).sort())
    expect(Object.keys(toonView)).toHaveLength(37)
    // 任务描述直接在详情里：重复任务的常设标准不用再翻创建事件。
    expect(toonView.description).toBe('任务描述')
    for (const removed of [
      'agentIds',
      'pausedAgentIds',
      'executorAgentId',
      'reviewerAgentId',
      'credentialIds',
      'referencedRepoIds',
      'relatedIds',
      'recurringAgentIds',
    ]) {
      expect(toonView).not.toHaveProperty(removed)
      expect(jsonView).not.toHaveProperty(removed)
    }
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

  it('task update --repo-id 携带换库参数', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--repo-id', '2'],
      { id: 9, repoId: 2, title: 'T' },
    )

    expect(result.exitCode).toBe(0)
    expect(requests[0]?.body).toMatchObject({ id: 9, repoId: 2 })
  })

  it('task update --clear-parent sends parentTaskId null and projects it', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--clear-parent'],
      { id: 9, parentTaskId: null },
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toMatchObject({ id: 9, parentTaskId: null })
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded.parentTaskId).toBeNull()
  })

  it('task update combines --title and --parent-task-id in one task/update request', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--title', 'T', '--parent-task-id', '5'],
      { id: 9, title: 'T', parentTaskId: 5 },
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toMatchObject({ id: 9, title: 'T', parentTaskId: 5 })
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded.parentTaskId).toBe(5)
  })

  it('rejects both parent flags before HTTP', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--parent-task-id', '5', '--clear-parent'],
      { id: 9 },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('--parent-task-id 与 --clear-parent 不能同时使用')
    expect(requests).toEqual([])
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

describe('task list pagination contract', () => {
  const listPage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    items: [
      {
        id: 43593,
        title: '任务 A',
        status: 'open',
        workflowStage: 'discussing',
        updatedAt: 1758557943000,
        description: '很长的描述',
      },
    ],
    total: 46,
    hasMore: true,
    nextCursor: 'cursor-1',
    ...overrides,
  })

  it('默认只取 open 第一页，并在默认输出里保留分页元数据', async () => {
    const { result, requests } = await runWithJsonResponse(['task', 'list'], listPage())

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toEqual({ status: 'open', limit: 50 })
    const decoded = decode(result.stdout.trim()) as {
      total: number
      hasMore: boolean
      nextCursor: string
      items: Array<Record<string, unknown>>
    }
    expect(decoded.total).toBe(46)
    expect(decoded.hasMore).toBe(true)
    expect(decoded.nextCursor).toBe('cursor-1')
    expect(decoded.items[0]).toMatchObject({
      id: 43593,
      status: 'open',
      workflowStage: 'discussing',
    })
    expect(decoded.items[0]).not.toHaveProperty('description')
    expect(decoded.items[0]?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('--json 保留 Server 原始全字段与分页元数据', async () => {
    const { result, requests } = await runWithJsonResponse(['--json', 'task', 'list'], listPage())

    expect(requests[0]?.body).toEqual({ status: 'open', limit: 50 })
    const parsed = JSON.parse(result.stdout) as {
      items: Array<Record<string, unknown>>
      total: number
      hasMore: boolean
      nextCursor: string
    }
    expect(parsed.items[0]?.description).toBe('很长的描述')
    expect(parsed.total).toBe(46)
    expect(parsed.hasMore).toBe(true)
    expect(parsed.nextCursor).toBe('cursor-1')
  })

  it('--status all 不传 status，仍按 limit 走分页', async () => {
    const { requests } = await runWithJsonResponse(
      ['task', 'list', '--status', 'all', '--limit', '5'],
      listPage(),
    )
    expect(requests[0]?.body).toEqual({ limit: 5 })
  })

  it('--status closed 与 --cursor 一起透传', async () => {
    const { requests } = await runWithJsonResponse(
      ['task', 'list', '--status', 'closed', '--cursor', 'c2', '--limit', '2'],
      listPage(),
    )
    expect(requests[0]?.body).toEqual({ status: 'closed', cursor: 'c2', limit: 2 })
  })

  it('--repo-id 可重复或逗号分隔，合并为去重的 repoIds', async () => {
    const { requests } = await runWithJsonResponse(
      ['task', 'list', '--repo-id', '3', '--repo-id', '4,5,3'],
      listPage(),
    )
    expect(requests[0]?.body).toEqual({ status: 'open', limit: 50, repoIds: [3, 4, 5] })
  })

  it('--is-recurring 透传 isRecurring', async () => {
    const { requests } = await runWithJsonResponse(['task', 'list', '--is-recurring'], listPage())
    expect(requests[0]?.body).toEqual({ status: 'open', limit: 50, isRecurring: true })
  })

  it('空页元数据为 0/false/null 时不被省略', async () => {
    const { result } = await runWithJsonResponse(
      ['task', 'list'],
      listPage({ items: [], total: 0, hasMore: false, nextCursor: null }),
    )
    const decoded = decode(result.stdout.trim()) as {
      total: number
      hasMore: boolean
      nextCursor: null
      items: unknown[]
    }
    expect(decoded.total).toBe(0)
    expect(decoded.hasMore).toBe(false)
    expect(decoded.nextCursor).toBeNull()
    expect(decoded.items).toEqual([])
  })

  it.each([
    [['task', 'list', '--limit', '0'], 'limit 必须是 1..100 的整数'],
    [['task', 'list', '--limit', '101'], 'limit 必须是 1..100 的整数'],
    [['task', 'list', '--limit', 'x'], 'limit 必须是 1..100 的整数'],
    [['task', 'list', '--repo-id', '0'], 'Repo ID 必须是正整数'],
  ] as const)('校验失败在 HTTP 前退出: %j', async (argv, message) => {
    const { result, requests } = await runWithJsonResponse([...argv], listPage())

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(message)
    expect(requests).toEqual([])
  })
})

describe('task events --max-tokens output', () => {
  const makeEvents = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: index + 1,
      taskId: 9,
      type: 'comment',
      authorId: 99,
      authorType: 'agent',
      createdAt: 1756512345000 + index * 1000,
      content: 'x'.repeat(20),
    }))

  const selectedIds = (items: Array<Record<string, unknown>>): number[] =>
    items.filter((item) => item.type !== 'task_events_omitted').map((item) => item.id as number)
  const omissions = (items: Array<Record<string, unknown>>): Array<Record<string, number>> =>
    items.filter((item) => item.type === 'task_events_omitted') as Array<Record<string, number>>

  it('不传 --max-tokens 时输出与现状一致，不追加预算字段', async () => {
    const event = makeEvents(1)[0]
    const { result } = await runWithJsonResponse(['--json', 'task', 'events', '--id', '9'], {
      items: [event],
    })

    const parsed = JSON.parse(result.stdout) as Record<string, unknown>
    expect(parsed).toEqual({ items: [event] })
    expect(parsed).not.toHaveProperty('estimatedTokens')
    expect(parsed).not.toHaveProperty('overflow')
  })

  it('预算内返回事件与省略节点混排列表，顺序一致且可完整重建', async () => {
    const events = makeEvents(200)
    const { result } = await runWithJsonResponse(
      ['--json', 'task', 'events', '--id', '9', '--max-tokens', '3000'],
      { items: events },
    )

    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(result.stdout) as {
      items: Array<Record<string, unknown>>
      estimatedTokens: number
      overflow: boolean
    }
    expect(parsed.overflow).toBe(false)
    expect(Number.isInteger(parsed.estimatedTokens)).toBe(true)
    expect(parsed.estimatedTokens).toBeGreaterThan(0)
    expect(parsed.estimatedTokens).toBeLessThanOrEqual(3000)

    // 省略节点与真实事件混排在同一个列表里，整体按顺序键升序。
    const orderKeys = parsed.items.map((item) =>
      item.type === 'task_events_omitted' ? (item.fromId as number) : (item.id as number),
    )
    expect(orderKeys).toEqual([...orderKeys].sort((left, right) => left - right))

    // 选中事件不重复；选中 + 省略等于总数，且省略区间内的事件确实未被选中。
    const ids = selectedIds(parsed.items)
    expect(new Set(ids).size).toBe(ids.length)
    const omitted = omissions(parsed.items)
    expect(omitted.length).toBeGreaterThan(0)
    expect(ids.length + omitted.reduce((sum, item) => sum + item.count, 0)).toBe(200)
    for (const item of omitted) {
      expect(item.toId - item.fromId + 1).toBe(item.count)
      for (let id = item.fromId; id <= item.toId; id += 1) {
        expect(ids).not.toContain(id)
      }
    }
  })

  it('P0 超预算时 overflow 为 true，仍保留负责人评论与首尾各 10 条', async () => {
    const events = makeEvents(60).map((event, index) =>
      index % 5 === 0 ? { ...event, authorType: 'user', authorId: 1 } : event,
    )
    const { result } = await runWithJsonResponse(
      ['--json', 'task', 'events', '--id', '9', '--max-tokens', '1'],
      { items: events },
    )

    const parsed = JSON.parse(result.stdout) as {
      items: Array<Record<string, unknown>>
      overflow: boolean
    }
    expect(parsed.overflow).toBe(true)
    const ids = selectedIds(parsed.items)
    for (const event of events.filter((item) => item.authorType === 'user')) {
      expect(ids).toContain(event.id)
    }
    for (const event of [...events.slice(0, 10), ...events.slice(-10)]) {
      expect(ids).toContain(event.id)
    }
  })

  it('默认 TOON 输出含省略节点与预算字段，事件时间戳仍归一为 ISO', async () => {
    const events = makeEvents(200)
    const { result } = await runWithJsonResponse(
      ['task', 'events', '--id', '9', '--max-tokens', '3000'],
      { items: events },
    )

    expect(result.stdout).toContain('type: task_events_omitted')
    const decoded = decode(result.stdout.trim()) as {
      items: Array<Record<string, unknown>>
      estimatedTokens: number
      overflow: boolean
    }
    expect(decoded.overflow).toBe(false)
    expect(typeof decoded.estimatedTokens).toBe('number')
    const orderKeys = decoded.items.map((item) =>
      item.type === 'task_events_omitted' ? (item.fromId as number) : (item.id as number),
    )
    expect(orderKeys).toEqual([...orderKeys].sort((left, right) => left - right))
    const firstEvent = decoded.items.find((item) => item.type !== 'task_events_omitted')
    expect(firstEvent?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('--max-tokens 可与区间参数组合，不改写请求区间', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        '--json',
        'task',
        'events',
        '--id',
        '9',
        '--from-id',
        '5',
        '--to-id',
        '6',
        '--max-tokens',
        '100000',
      ],
      { items: makeEvents(2) },
    )

    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toEqual({ taskId: 9, afterEventId: 4, throughEventId: 6, limit: 100 })
    expect(JSON.parse(result.stdout).items).toHaveLength(2)
  })

  it('触及 2000 条安全上限时仍返回 truncatedAfterEventId', async () => {
    const result = await runCli({
      argv: ['--json', 'task', 'events', '--id', '9', '--max-tokens', '5000'],
      env: { BEECODEAI_SESSION_CONTEXT: testContext },
      cwd: '/workdir',
      fetch: async (input, init) => {
        const request = new Request(input, init)
        const body = (await request.json()) as { afterEventId: number }
        const after = body.afterEventId
        const items = Array.from({ length: 100 }, (_, index) => ({
          id: after + index + 1,
          taskId: 9,
          type: 'comment',
          authorId: 99,
          authorType: 'agent',
          createdAt: 1756512345000,
          content: 'x'.repeat(20),
        }))
        return Response.json({ items, hasMore: true, nextAfterEventId: after + 100 })
      },
    })

    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(result.stdout) as { truncatedAfterEventId?: number }
    expect(parsed.truncatedAfterEventId).toBe(2000)
  })

  it.each([['0'], ['-5'], ['1.5'], ['x']])(
    '--max-tokens %s 非法时在 HTTP 前失败',
    async (value) => {
      const { result, requests } = await runWithJsonResponse(
        ['task', 'events', '--id', '9', '--max-tokens', value],
        { items: [] },
      )

      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('--max-tokens 必须是正整数')
      expect(requests).toEqual([])
    },
  )
})

describe('task recurring options', () => {
  const createBase = ['task', 'create', '--repo-id', '2', '--title', 'T', '--source-event', '1']

  it('create 手动重复：透传 isRecurring 与 recurringAgentIds，不带周期字段', async () => {
    const { result, requests } = await runWithJsonResponse(
      [...createBase, '--is-recurring', '--recurring-agent', '80'],
      { id: 9 },
    )

    expect(result.exitCode).toBe(0)
    const body = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))
      ?.body as Record<string, unknown>
    expect(body).toMatchObject({
      repoId: 2,
      title: 'T',
      sourceEventId: 1,
      isRecurring: true,
      recurringAgentIds: [80],
    })
    expect(body).not.toHaveProperty('recurrenceRule')
    expect(body).not.toHaveProperty('dtstart')
  })

  it('create 定时重复：透传 RRULE 与 dtstart（ISO + 偏移转 epoch ms）', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        ...createBase,
        '--is-recurring',
        '--recurrence-rule',
        'FREQ=DAILY;INTERVAL=1',
        '--dtstart',
        '2026-10-18T09:00:00+08:00',
        '--recurring-agent',
        '80',
      ],
      { id: 9 },
    )

    expect(result.exitCode).toBe(0)
    const createRequest = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))
    expect(createRequest?.body).toMatchObject({
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY;INTERVAL=1',
      dtstart: 1792285200000,
      recurringAgentIds: [80],
    })
  })

  it('create 只给 --recurring-agent 时隐式开启重复任务', async () => {
    const { result, requests } = await runWithJsonResponse(
      [...createBase, '--recurring-agent', '80'],
      { id: 9 },
    )

    expect(result.exitCode).toBe(0)
    const body = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))?.body
    expect(body).toMatchObject({ isRecurring: true, recurringAgentIds: [80] })
  })

  it('create 13 位 epoch 毫秒 dtstart 原样透传', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        ...createBase,
        '--is-recurring',
        '--recurrence-rule',
        'FREQ=DAILY',
        '--dtstart',
        '1756512345678',
      ],
      { id: 9 },
    )

    expect(result.exitCode).toBe(0)
    const createRequest = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))
    expect(createRequest?.body).toMatchObject({ dtstart: 1756512345678 })
  })

  it('update --no-recurring 只透传 isRecurring=false', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--no-recurring'],
      { id: 9 },
    )

    expect(result.exitCode).toBe(0)
    const body = requests[0]?.body as Record<string, unknown>
    expect(body).toMatchObject({ id: 9, isRecurring: false })
    expect(body).not.toHaveProperty('recurrenceRule')
    expect(body).not.toHaveProperty('dtstart')
    expect(body).not.toHaveProperty('recurringAgentIds')
  })

  it('update --clear-recurrence-rule 清空定时规则且不动 isRecurring', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--clear-recurrence-rule'],
      { id: 9 },
    )

    expect(result.exitCode).toBe(0)
    const body = requests[0]?.body as Record<string, unknown>
    expect(body).toMatchObject({ id: 9, recurrenceRule: null, dtstart: null })
    expect(body).not.toHaveProperty('isRecurring')
  })

  it.each([
    [['--is-recurring', '--no-recurring'], '--is-recurring 与 --no-recurring 不能同时使用'],
    [
      ['--no-recurring', '--recurrence-rule', 'FREQ=DAILY'],
      '--no-recurring 不能与其它重复设置选项同时使用',
    ],
    [
      ['--no-recurring', '--recurring-agent', '80'],
      '--no-recurring 不能与其它重复设置选项同时使用',
    ],
    [
      ['--clear-recurrence-rule', '--recurrence-rule', 'FREQ=DAILY'],
      '--clear-recurrence-rule 不能与 --recurrence-rule/--dtstart 同时使用',
    ],
    [
      ['--clear-recurrence-rule', '--dtstart', '1756512345678'],
      '--clear-recurrence-rule 不能与 --recurrence-rule/--dtstart 同时使用',
    ],
  ] as const)('update 冲突 flag 在 HTTP 前失败: %j', async (extra, message) => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', ...extra],
      { id: 9 },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(message)
    expect(requests).toEqual([])
  })

  it.each([['2026-10-18'], ['20261018'], ['abc']])('--dtstart %s 在 HTTP 前失败', async (value) => {
    const { result, requests } = await runWithJsonResponse(
      [
        'task',
        'create',
        '--repo-id',
        '2',
        '--title',
        'T',
        '--source-event',
        '1',
        '--dtstart',
        value,
      ],
      { id: 9 },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('--dtstart 需要 ISO 8601 日期时间')
    expect(requests).toEqual([])
  })

  it('create 重复任务显式 --timezone 原样透传', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        ...createBase,
        '--is-recurring',
        '--recurrence-rule',
        'FREQ=DAILY',
        '--dtstart',
        '2026-10-18T09:00:00+08:00',
        '--timezone',
        'Europe/London',
      ],
      { id: 9 },
    )

    expect(result.exitCode).toBe(0)
    const createRequest = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))
    expect(createRequest?.body).toMatchObject({ timezone: 'Europe/London' })
  })

  it('create 重复任务不传 --timezone 时继承当前任务时区', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        ...createBase,
        '--is-recurring',
        '--recurrence-rule',
        'FREQ=DAILY',
        '--dtstart',
        '2026-10-18T09:00:00+08:00',
      ],
      { id: 9, timezone: 'Asia/Shanghai' },
    )

    expect(result.exitCode).toBe(0)
    const createRequest = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))
    expect(createRequest?.body).toMatchObject({ timezone: 'Asia/Shanghai' })
  })

  it('create 普通任务也带时区（显式优先）', async () => {
    const { result, requests } = await runWithJsonResponse(
      [...createBase, '--timezone', 'Europe/London'],
      { id: 9, timezone: 'Asia/Shanghai' },
    )

    expect(result.exitCode).toBe(0)
    const createRequest = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))
    expect(createRequest?.body).toMatchObject({ timezone: 'Europe/London' })
  })

  it('create 普通任务不传 --timezone 时继承当前任务时区', async () => {
    const { result, requests } = await runWithJsonResponse(createBase, {
      id: 9,
      timezone: 'Asia/Shanghai',
    })

    expect(result.exitCode).toBe(0)
    const createRequest = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))
    expect(createRequest?.body).toMatchObject({ timezone: 'Asia/Shanghai' })
  })

  it('create 当前任务没有时区时用本机时区', async () => {
    const { result, requests } = await runWithJsonResponse(createBase, { id: 9 })

    expect(result.exitCode).toBe(0)
    const createRequest = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))
    expect(createRequest?.body).toMatchObject({
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
  })

  it('create 本机时区也取不到时报错，不落 UTC', async () => {
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: '' } as Intl.ResolvedDateTimeFormatOptions)
    try {
      const { result, requests } = await runWithJsonResponse(createBase, { id: 9 })
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('无法确定本机时区，请用 --timezone 指定')
      expect(requests.some((entry) => entry.request.url.endsWith('/api/task/create'))).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('update 单独 --timezone 只提交时区', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--timezone', 'Asia/Shanghai'],
      { id: 9 },
    )

    expect(result.exitCode).toBe(0)
    const updateRequest = requests.find((entry) => entry.request.url.endsWith('/api/task/update'))
    expect(updateRequest?.body).toMatchObject({ id: 9, timezone: 'Asia/Shanghai' })
    expect(updateRequest?.body).not.toHaveProperty('recurrenceRule')
    expect(updateRequest?.body).not.toHaveProperty('dtstart')
  })

  it('update 单改时区不能和标题一起提交', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--timezone', 'Asia/Shanghai', '--title', '改名'],
      { id: 9 },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('--timezone 单独提交只改时区')
    expect(requests).toEqual([])
  })

  it('update 不传 --timezone 时不提交时区（保留任务原值）', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'task',
        'update',
        '--id',
        '9',
        '--recurrence-rule',
        'FREQ=DAILY',
        '--dtstart',
        '1756512345678',
      ],
      { id: 9 },
    )

    expect(result.exitCode).toBe(0)
    const updateRequest = requests.find((entry) => entry.request.url.endsWith('/api/task/update'))
    expect(updateRequest?.body).toMatchObject({ id: 9, recurrenceRule: 'FREQ=DAILY' })
    expect(updateRequest?.body).not.toHaveProperty('timezone')
  })

  it('update 显式 --timezone 随规则一起提交', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'task',
        'update',
        '--id',
        '9',
        '--recurrence-rule',
        'FREQ=DAILY',
        '--dtstart',
        '1756512345678',
        '--timezone',
        'UTC',
      ],
      { id: 9 },
    )

    expect(result.exitCode).toBe(0)
    const updateRequest = requests.find((entry) => entry.request.url.endsWith('/api/task/update'))
    expect(updateRequest?.body).toMatchObject({ timezone: 'UTC' })
  })

  it('task get 默认输出读回重复设置并把时间归一为 ISO', async () => {
    const { result } = await runWithJsonResponse(['task', 'get', '--id', '9'], {
      id: 9,
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: 1756512345678,
      recurringAgentIds: [80],
      recurringAgents: [{ id: 80, name: 'Agent X' }],
      nextRunAt: 1756598745000,
    })

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded).toMatchObject({
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      recurringAgents: [{ id: 80, name: 'Agent X' }],
    })
    expect(decoded).not.toHaveProperty('recurringAgentIds')
    expect(decoded.dtstart).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(decoded.nextRunAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('task list 默认投影带 isRecurring', async () => {
    const { result } = await runWithJsonResponse(['task', 'list'], {
      items: [
        {
          id: 1,
          title: 'A',
          status: 'open',
          workflowStage: 'discussing',
          isRecurring: true,
          updatedAt: 1758557943000,
        },
      ],
      total: 1,
      hasMore: false,
      nextCursor: null,
    })

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as { items: Array<Record<string, unknown>> }
    expect(decoded.items[0]?.isRecurring).toBe(true)
  })
})
