import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { parseMemoryStatuses } from '../../src/cli/commands/memory.js'
import { runWithJsonResponse } from './run-cli-test-helpers'

const serverUrl = 'https://server.example.test/control/api'

describe('memory CLI', () => {
  it('records a new quote with its source text and scope', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'memory',
        'record',
        '--event',
        '212544',
        '--source-text',
        '不要过度设计',
        '--scope',
        'user',
        '--content',
        '从用户与业务出发做最小有效设计',
        '--background',
        '评审时新增了 3 张表',
        '--exposition',
        '复杂度提前固化会拖慢交付',
      ],
      { id: 88, kind: 'quote', status: 'draft' },
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].request.url).toBe(`${serverUrl}/memory/record`)
    expect(requests[0].body).toEqual({
      eventId: 212544,
      sourceText: '不要过度设计',
      content: '从用户与业务出发做最小有效设计',
      background: '评审时新增了 3 张表',
      exposition: '复杂度提前固化会拖慢交付',
      scope: 'user',
    })
    expect(decode(result.stdout.trim())).toEqual({ id: 88, kind: 'quote', status: 'draft' })
  })

  it('records a cross-task reinforce with reinforceId and no scope', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'memory',
        'record',
        '--event',
        '300001',
        '--source-text',
        '这次又踩了同样的坑',
        '--reinforce',
        '12',
        '--content',
        '最小有效设计',
        '--background',
        '同类返工再次出现',
        '--exposition',
        '过度抽象增加维护面',
      ],
      { id: 89, kind: 'reinforce', status: 'draft' },
    )

    expect(result.exitCode).toBe(0)
    expect(requests[0].body).toEqual({
      eventId: 300001,
      sourceText: '这次又踩了同样的坑',
      content: '最小有效设计',
      background: '同类返工再次出现',
      exposition: '过度抽象增加维护面',
      reinforceId: 12,
    })
  })

  it('records a forget against a target memory', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'memory',
        'record',
        '--event',
        '300002',
        '--source-text',
        '这条已经不作数了',
        '--forget',
        '12',
        '--content',
        '旧规则已失效',
        '--background',
        'Boss 推翻了先前结论',
        '--exposition',
        '继续沿用会误导后续任务',
      ],
      { id: 90, kind: 'forgot', status: 'draft' },
    )

    expect(result.exitCode).toBe(0)
    expect(requests[0].body).toMatchObject({ eventId: 300002, forgetId: 12 })
  })

  it.each([
    [
      'no target',
      [
        'memory',
        'record',
        '--event',
        '1',
        '--source-text',
        's',
        '--content',
        'c',
        '--background',
        'b',
        '--exposition',
        'r',
      ],
    ],
    [
      'two targets',
      [
        'memory',
        'record',
        '--event',
        '1',
        '--source-text',
        's',
        '--scope',
        'user',
        '--reinforce',
        '2',
        '--content',
        'c',
        '--background',
        'b',
        '--exposition',
        'r',
      ],
    ],
    [
      'invalid scope',
      [
        'memory',
        'record',
        '--event',
        '1',
        '--source-text',
        's',
        '--scope',
        'agent',
        '--content',
        'c',
        '--background',
        'b',
        '--exposition',
        'r',
      ],
    ],
  ] as const)(
    'rejects an invalid record locally without any HTTP request: %s',
    async (_name, argv) => {
      const { result, requests } = await runWithJsonResponse([...argv], {})
      expect(result.exitCode).toBe(1)
      expect(requests).toEqual([])
    },
  )

  it.each([
    [['memory', 'review', '88', '--accept'], { id: 88, action: 'accept' }],
    [['memory', 'review', '88', '--reject'], { id: 88, action: 'reject' }],
  ] as const)('reviews a draft via %j', async (argv, body) => {
    const { result, requests } = await runWithJsonResponse([...argv], {
      id: 88,
      kind: 'quote',
      status: 'unverified',
    })
    expect(result.exitCode).toBe(0)
    expect(requests[0].request.url).toBe(`${serverUrl}/memory/review`)
    expect(requests[0].body).toEqual(body)
  })

  it.each([
    ['no action', ['memory', 'review', '88']],
    ['both actions', ['memory', 'review', '88', '--accept', '--reject']],
    ['missing id', ['memory', 'review', '--accept']],
  ] as const)(
    'rejects an invalid review locally without any HTTP request: %s',
    async (_name, argv) => {
      const { result, requests } = await runWithJsonResponse([...argv], {})
      expect(result.exitCode).toBe(1)
      expect(requests).toEqual([])
    },
  )

  it('points to the restore command when accept evicts entries', async () => {
    const { result } = await runWithJsonResponse(['memory', 'review', '88', '--accept'], {
      id: 88,
      kind: 'quote',
      status: 'active',
      deleted: false,
      evicted: [{ id: 12, content: '旧条目' }],
    })
    expect(result.exitCode).toBe(0)
    expect(decode(result.stdout.trim())).toEqual({
      id: 88,
      kind: 'quote',
      status: 'active',
      deleted: false,
      evicted: [{ id: 12, content: '旧条目' }],
      hint: '淘汰后有具体损失的条目用 beecodeai memory restore <id> 恢复。',
    })
  })

  it.each([
    ['nothing was evicted', '--accept', { status: 'verified', deleted: false }],
    ['the draft was rejected', '--reject', { status: null, deleted: true }],
  ] as const)('adds no restore hint when %s', async (_name, action, extra) => {
    const { result } = await runWithJsonResponse(['memory', 'review', '88', action], {
      id: 88,
      kind: 'quote',
      evicted: [],
      ...extra,
    })
    expect(result.exitCode).toBe(0)
    expect(decode(result.stdout.trim())).not.toHaveProperty('hint')
  })

  it('outputs the same object for TOON and --json', async () => {
    const response = {
      id: 88,
      kind: 'quote',
      status: 'active',
      deleted: false,
      evicted: [{ id: 12, content: '旧条目' }],
    }
    const toon = await runWithJsonResponse(['memory', 'review', '88', '--accept'], response)
    const json = await runWithJsonResponse(
      ['--json', 'memory', 'review', '88', '--accept'],
      response,
    )
    expect(toon.result.exitCode).toBe(0)
    expect(json.result.exitCode).toBe(0)
    const toonView = decode(toon.result.stdout.trim())
    expect(toonView).toEqual(JSON.parse(json.result.stdout))
    expect(toonView).toMatchObject({
      hint: '淘汰后有具体损失的条目用 beecodeai memory restore <id> 恢复。',
    })
  })

  it('lists the default injectable quote set with an empty body', async () => {
    const { result, requests } = await runWithJsonResponse(['memory', 'list'], { items: [] })
    expect(result.exitCode).toBe(0)
    expect(requests[0].request.url).toBe(`${serverUrl}/memory/list`)
    expect(requests[0].body).toEqual({})
    expect(decode(result.stdout.trim())).toEqual({ items: [] })
  })

  it('forwards user, kind, statuses and include-deleted', async () => {
    const { requests } = await runWithJsonResponse(
      [
        'memory',
        'list',
        '--user',
        '75',
        '--kind',
        'all',
        '--status',
        'draft,active',
        '--status',
        'verified',
        '--include-deleted',
      ],
      { items: [] },
    )
    expect(requests[0].body).toEqual({
      userId: 75,
      kind: 'all',
      status: ['draft', 'active', 'verified'],
      includeDeleted: true,
    })
  })

  it('forwards team, parent, and status=all', async () => {
    const { requests } = await runWithJsonResponse(
      ['memory', 'list', '--team', '29', '--parent', '12', '--status', 'all'],
      { items: [] },
    )
    expect(requests[0].body).toEqual({ teamId: 29, status: 'all', parentId: 12 })
  })

  it('renders list rows through the shared TOON output', async () => {
    const { result } = await runWithJsonResponse(['memory', 'list'], {
      items: [
        {
          id: 1,
          kind: 'quote',
          status: 'unverified',
          parentId: null,
          scope: 'user',
          content: '规则',
          reinforceCount: 2,
          sourceTaskId: 1019,
          sourceTaskTitle: '任务',
          createdAt: 1_776_000_000_000,
          deletedAt: null,
        },
      ],
    })
    const decoded = decode(result.stdout.trim()) as {
      items: Array<{ id: number; kind: string; scope: string; content: string; createdAt: string }>
    }
    expect(decoded.items[0]?.id).toBe(1)
    expect(decoded.items[0]?.kind).toBe('quote')
    expect(decoded.items[0]?.scope).toBe('user')
    expect(decoded.items[0]?.content).toBe('规则')
    expect(decoded.items[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('prints the raw API response unchanged in JSON mode', async () => {
    const response = {
      items: [
        {
          id: 1,
          kind: 'quote',
          status: 'unverified',
          parentId: null,
          content: '规则',
          reinforceCount: 0,
          sourceTaskId: 1019,
          sourceTaskTitle: null,
          createdAt: 1,
          deletedAt: null,
        },
      ],
    }
    const { result } = await runWithJsonResponse(['--json', 'memory', 'list'], response)
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(response)
  })

  it.each([
    ['user and team', ['memory', 'list', '--user', '75', '--team', '29']],
    ['unknown status', ['memory', 'list', '--status', 'bogus']],
    ['all mixed with a value', ['memory', 'list', '--status', 'all,draft']],
  ] as const)(
    'rejects an invalid list locally without any HTTP request: %s',
    async (_name, argv) => {
      const { result, requests } = await runWithJsonResponse([...argv], {})
      expect(result.exitCode).toBe(1)
      expect(requests).toEqual([])
    },
  )

  it('gets any entry by id', async () => {
    const response = {
      entry: { id: 42, kind: 'reinforce', status: 'active' },
      children: [],
      deletedChildren: [],
      parent: { id: 12, kind: 'quote', content: '父规则' },
      source: { eventId: 1, taskId: 2, taskTitle: null, text: '原话', userId: 3, createdAt: 4 },
    }
    const { result, requests } = await runWithJsonResponse(
      ['--json', 'memory', 'get', '42'],
      response,
    )
    expect(result.exitCode).toBe(0)
    expect(requests[0].request.url).toBe(`${serverUrl}/memory/get`)
    expect(requests[0].body).toEqual({ id: 42 })
    expect(JSON.parse(result.stdout)).toEqual(response)
  })

  it('hides the pre-deletion status of a deleted entry and its deleted children', async () => {
    const response = {
      entry: {
        id: 42,
        kind: 'reinforce',
        status: 'active',
        deletedAt: 123,
        selfDeleted: true,
        deletedReason: 'evicted',
      },
      children: [],
      deletedChildren: [{ id: 43, kind: 'reinforce', status: 'active', content: '强化' }],
      parent: null,
      source: { eventId: 1, taskId: 2, taskTitle: null, text: '原话', userId: 3, createdAt: 4 },
    }
    const json = await runWithJsonResponse(['--json', 'memory', 'get', '42'], response)
    expect(json.result.exitCode).toBe(0)
    const view = JSON.parse(json.result.stdout) as {
      entry: Record<string, unknown>
      deletedChildren: Array<Record<string, unknown>>
    }
    expect(view.entry).toMatchObject({
      status: null,
      deletedAt: 123,
      selfDeleted: true,
      deletedReason: 'evicted',
    })
    expect(view.deletedChildren[0]?.status).toBeNull()

    const toon = await runWithJsonResponse(['memory', 'get', '42'], response)
    const toonView = decode(toon.result.stdout.trim()) as {
      entry: Record<string, unknown>
      deletedChildren: Array<Record<string, unknown>>
    }
    expect(toonView.entry.status).toBeNull()
    expect(toonView.deletedChildren[0]?.status).toBeNull()
  })

  it('keeps the status of a live entry', async () => {
    const response = {
      entry: {
        id: 42,
        kind: 'quote',
        status: 'verified',
        deletedAt: null,
        selfDeleted: false,
        deletedReason: null,
      },
      children: [],
      deletedChildren: [],
      parent: null,
      source: { eventId: 1, taskId: 2, taskTitle: null, text: '原话', userId: 3, createdAt: 4 },
    }
    const { result } = await runWithJsonResponse(['--json', 'memory', 'get', '42'], response)
    expect(result.exitCode).toBe(0)
    expect((JSON.parse(result.stdout) as { entry: { status: string } }).entry.status).toBe(
      'verified',
    )
  })

  it('keeps the row status when only the parent memory is deleted', async () => {
    const response = {
      entry: {
        id: 42,
        kind: 'reinforce',
        status: 'active',
        deletedAt: 123,
        selfDeleted: false,
        deletedReason: 'parent-deleted',
      },
      children: [],
      deletedChildren: [],
      parent: null,
      source: { eventId: 1, taskId: 2, taskTitle: null, text: '原话', userId: 3, createdAt: 4 },
    }
    const { result } = await runWithJsonResponse(['--json', 'memory', 'get', '42'], response)
    expect(result.exitCode).toBe(0)
    expect((JSON.parse(result.stdout) as { entry: { status: string } }).entry.status).toBe('active')
  })

  it('hides status only for deleted list rows', async () => {
    const response = {
      items: [
        {
          id: 1,
          kind: 'quote',
          status: 'draft',
          parentId: null,
          scope: 'user',
          content: '已删草稿',
          reinforceCount: 0,
          sourceTaskId: 1019,
          sourceTaskTitle: null,
          createdAt: 1,
          deletedAt: 123,
        },
        {
          id: 2,
          kind: 'quote',
          status: 'unverified',
          parentId: null,
          scope: 'user',
          content: '生效记忆',
          reinforceCount: 0,
          sourceTaskId: 1019,
          sourceTaskTitle: null,
          createdAt: 2,
          deletedAt: null,
        },
      ],
    }
    const json = await runWithJsonResponse(
      ['--json', 'memory', 'list', '--include-deleted'],
      response,
    )
    expect(json.result.exitCode).toBe(0)
    const jsonView = JSON.parse(json.result.stdout) as { items: Array<{ status: string | null }> }
    expect(jsonView.items.map((item) => item.status)).toEqual([null, 'unverified'])

    const toon = await runWithJsonResponse(['memory', 'list', '--include-deleted'], response)
    const toonView = decode(toon.result.stdout.trim()) as {
      items: Array<{ status: string | null }>
    }
    expect(toonView.items.map((item) => item.status)).toEqual([null, 'unverified'])
  })

  it('deletes a memory by id', async () => {
    const { result, requests } = await runWithJsonResponse(['memory', 'delete', '42'], {})
    expect(result.exitCode).toBe(0)
    expect(requests[0].request.url).toBe(`${serverUrl}/memory/delete`)
    expect(requests[0].body).toEqual({ id: 42 })
  })

  it('restores a soft-deleted memory by id', async () => {
    const { result, requests } = await runWithJsonResponse(['--json', 'memory', 'restore', '42'], {
      id: 42,
      kind: 'quote',
      status: 'unverified',
    })
    expect(result.exitCode).toBe(0)
    expect(requests[0].request.url).toBe(`${serverUrl}/memory/restore`)
    expect(requests[0].body).toEqual({ id: 42 })
    expect(JSON.parse(result.stdout)).toEqual({ id: 42, kind: 'quote', status: 'unverified' })
  })
})

describe('parseMemoryStatuses', () => {
  it('returns undefined when no status is supplied', () => {
    expect(parseMemoryStatuses([])).toBeUndefined()
  })

  it('flattens repeats and comma-separated values without duplicates', () => {
    expect(parseMemoryStatuses(['draft,active', 'verified', 'draft'])).toEqual([
      'draft',
      'active',
      'verified',
    ])
  })

  it('accepts all as the sole value', () => {
    expect(parseMemoryStatuses(['all'])).toBe('all')
  })

  it('rejects all mixed with other values and unknown statuses', () => {
    expect(() => parseMemoryStatuses(['all,draft'])).toThrow(/不能与其他状态/)
    expect(() => parseMemoryStatuses(['bogus'])).toThrow(/未知/)
  })
})
