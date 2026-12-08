import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

describe('pr CLI', () => {
  it.each(['view', 'merge'] as const)(
    'routes pr %s with the current task identity',
    async (command) => {
      const { result, requests } = await runWithJsonResponse(
        ['--json', 'pr', command, '--url', 'https://github.com/acme/app/pull/12'],
        command === 'merge' ? { outcome: 'merged' } : { title: 'PR' },
      )

      expect(result.exitCode).toBe(0)
      expect(requests).toHaveLength(1)
      expect(requests[0].request.url).toBe(
        `https://server.example.test/control/api/pullRequest/${command}`,
      )
      expect(requests[0].body).toEqual({ taskId: 1019, url: 'https://github.com/acme/app/pull/12' })
      expect(requests[0].request.headers.get('authorization')).toBe(
        'Computer 1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      )
      expect(requests[0].request.headers.get('x-beecodeai-caller-session-id')).toBe('305925')
      expect(requests[0].request.headers.get('x-beecodeai-session-context')).toBeNull()
    },
  )

  it('routes pr create with the current task identity and no platform/task flags', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        '--json',
        'pr',
        'create',
        '--title',
        'Add feature',
        '--body',
        'body',
        '--base',
        'main',
        '--head',
        'feature',
        '--draft',
      ],
      { canonicalUrl: 'https://github.com/acme/app/pull/12', snapshot: null },
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].request.url).toBe(
      'https://server.example.test/control/api/pullRequest/create',
    )
    expect(requests[0].body).toEqual({
      title: 'Add feature',
      body: 'body',
      base: 'main',
      head: 'feature',
      draft: true,
    })
    expect(requests[0].request.headers.get('x-beecodeai-caller-session-id')).toBe('305925')
  })

  it('routes pr create to an explicit repo with --repo-id and --head', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        '--json',
        'pr',
        'create',
        '--title',
        'T',
        '--repo-id',
        '7',
        '--head',
        'feature',
        '--base',
        'main',
      ],
      { canonicalUrl: 'https://github.com/acme/other/pull/1', snapshot: null },
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].body).toEqual({
      title: 'T',
      repoId: 7,
      base: 'main',
      head: 'feature',
      draft: false,
    })
  })

  it('rejects --repo-id without --head before HTTP', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['pr', 'create', '--title', 'T', '--repo-id', '7'],
      { canonicalUrl: 'https://github.com/acme/other/pull/1' },
    )

    expect(result.exitCode).toBe(1)
    expect(requests).toEqual([])
    expect(result.stderr).toContain('指定 --repo-id 时必须用 --head 指定源分支')
  })

  it('fails before HTTP when task context is absent', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['pr', 'view', '--url', 'https://github.com/acme/app/pull/12'],
      { title: 'unused' },
      { env: {} },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('无法确定 Task 上下文：缺少 session context')
    expect(requests).toEqual([])
  })

  it('returns a non-zero result when the platform does not merge', async () => {
    const { result } = await runWithJsonResponse(
      ['pr', 'merge', '--url', 'https://github.com/acme/app/pull/12'],
      { outcome: 'not_merged', diagnostic: 'branch protection blocked the merge' },
    )

    expect(result.exitCode).toBe(1)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded.outcome).toBe('not_merged')
  })

  it('reads pr create body from --body-file and encodes the URL plus snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-cli-'))
    const file = join(dir, 'body.md')
    writeFileSync(file, 'line1\nline2')
    try {
      const { result, requests } = await runWithJsonResponse(
        ['pr', 'create', '--title', 'T', '--body-file', file],
        {
          canonicalUrl: 'https://github.com/acme/app/pull/12',
          snapshot: { title: 'PR', state: 'open' },
        },
      )
      expect(result.exitCode).toBe(0)
      expect(requests[0].body).toEqual({ title: 'T', body: 'line1\nline2', draft: false })
      const decoded = decode(result.stdout.trim()) as {
        canonicalUrl: string
        snapshot: { title: string }
      }
      expect(decoded.canonicalUrl).toBe('https://github.com/acme/app/pull/12')
      expect(decoded.snapshot.title).toBe('PR')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects pr create when both --body and --body-file are given', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['pr', 'create', '--title', 'T', '--body', 'b', '--body-file', '/tmp/never-read'],
      { canonicalUrl: 'https://github.com/acme/app/pull/12' },
    )
    expect(result.exitCode).toBe(1)
    expect(requests).toEqual([])
    expect(result.stderr).toContain('--body 与 --body-file 不能同时使用')
  })

  it('renders the canonical change summary in human-readable PR views', async () => {
    const { result } = await runWithJsonResponse(
      ['pr', 'view', '--url', 'https://github.com/acme/app/pull/12'],
      {
        title: 'PR',
        changeSummary: {
          status: 'available',
          commitCount: 2,
          changedFileCount: 5,
          deletedFileCount: 1,
          addedLineCount: 72,
          deletedLineCount: 9,
          lowerBoundFields: ['deletedFileCount'],
        },
      },
    )

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as {
      changeSummary: { commitCount: number; changedFileCount: number; lowerBoundFields: string[] }
    }
    expect(decoded.changeSummary.commitCount).toBe(2)
    expect(decoded.changeSummary.changedFileCount).toBe(5)
    expect(decoded.changeSummary.lowerBoundFields).toContain('deletedFileCount')
  })

  it('renders an unavailable summary reason on the replacement status line', async () => {
    const { result } = await runWithJsonResponse(
      ['pr', 'view', '--url', 'https://gitlab.example.test/acme/app/-/merge_requests/12'],
      {
        title: 'MR',
        changeSummary: {
          status: 'unavailable',
          reason: 'GitLab API 返回 500\n响应未包含统计',
        },
      },
    )

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as { changeSummary: { reason: string } }
    expect(decoded.changeSummary.reason).toContain('响应未包含统计')
    expect(result.stdout).not.toContain('原因:')
  })

  it('routes pr list with the default state/limit and no taskId or platform', async () => {
    const { result, requests } = await runWithJsonResponse(['--json', 'pr', 'list'], {
      items: [],
      hasMore: false,
      executionComputer: { computerId: 1, name: 'C', mode: 'session', source: 'caller_session' },
    })

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].request.url).toBe('https://server.example.test/control/api/pullRequest/list')
    expect(requests[0].body).toEqual({ state: 'open', limit: 30 })
    expect(requests[0].request.headers.get('x-beecodeai-caller-session-id')).toBe('305925')
  })

  it('forwards every pr list filter and projects the TOON row fields', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'pr',
        'list',
        '--repo',
        'acme/other',
        '--state',
        'all',
        '--author',
        'dev',
        '--base',
        'main',
        '--label',
        'bug',
        '--label',
        'p1',
        '--created-after',
        '2026-09-01',
        '--created-before',
        '2026-09-30',
        '--updated-after',
        '2026-09-02',
        '--updated-before',
        '2026-09-29',
        '--limit',
        '5',
      ],
      {
        items: [
          {
            number: 42,
            title: 'Add',
            state: 'open',
            isDraft: false,
            author: 'dev',
            headLabel: 'feature',
            baseLabel: 'main',
            updatedAt: 1758500000000,
            canonicalUrl: 'https://github.com/acme/other/pull/42',
          },
        ],
        hasMore: true,
        executionComputer: { computerId: 1, name: 'C', mode: 'session', source: 'caller_session' },
      },
    )

    expect(result.exitCode).toBe(0)
    expect(requests[0].body).toEqual({
      state: 'all',
      limit: 5,
      repo: 'acme/other',
      author: 'dev',
      base: 'main',
      labels: ['bug', 'p1'],
      createdAfter: '2026-09-01',
      createdBefore: '2026-09-30',
      updatedAfter: '2026-09-02',
      updatedBefore: '2026-09-29',
    })
    const decoded = decode(result.stdout.trim()) as {
      hasMore: boolean
      items: Array<Record<string, unknown>>
    }
    expect(decoded.hasMore).toBe(true)
    expect(decoded.items[0]).toMatchObject({
      number: 42,
      canonicalUrl: 'https://github.com/acme/other/pull/42',
    })
    expect(typeof decoded.items[0]?.updatedAt).toBe('string')
    expect(result.stdout).not.toContain('executionComputer')
  })

  it('routes pr close with the current task identity', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['--json', 'pr', 'close', '--url', 'https://github.com/acme/app/pull/12'],
      { title: 'PR', state: 'closed' },
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].request.url).toBe(
      'https://server.example.test/control/api/pullRequest/close',
    )
    expect(requests[0].body).toEqual({ taskId: 1019, url: 'https://github.com/acme/app/pull/12' })
  })

  it('fails pr close when the platform did not close the change', async () => {
    const { result } = await runWithJsonResponse(
      ['pr', 'close', '--url', 'https://github.com/acme/app/pull/12'],
      { title: 'PR', state: 'open' },
    )
    expect(result.exitCode).toBe(1)
  })

  it('routes pr update with only the requested fields and reads the body from a file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pr-update-'))
    const file = join(dir, 'body.md')
    writeFileSync(file, 'line1\nline2')
    try {
      const { result, requests } = await runWithJsonResponse(
        [
          '--json',
          'pr',
          'update',
          '--url',
          'https://github.com/acme/app/pull/12',
          '--title',
          'T',
          '--body-file',
          file,
        ],
        { title: 'T', body: 'line1\nline2', state: 'open' },
      )
      expect(result.exitCode).toBe(0)
      expect(requests[0].request.url).toBe(
        'https://server.example.test/control/api/pullRequest/update',
      )
      expect(requests[0].body).toEqual({
        taskId: 1019,
        url: 'https://github.com/acme/app/pull/12',
        title: 'T',
        body: 'line1\nline2',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects pr update without any field before HTTP', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['pr', 'update', '--url', 'https://github.com/acme/app/pull/12'],
      { title: 'T' },
    )
    expect(result.exitCode).toBe(1)
    expect(requests).toEqual([])
    expect(result.stderr).toContain('至少指定 --title、--body 或 --body-file 中的一项')
  })

  it('rejects pr update when both --body and --body-file are given', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'pr',
        'update',
        '--url',
        'https://github.com/acme/app/pull/12',
        '--body',
        'b',
        '--body-file',
        '/tmp/never-read',
      ],
      { title: 'T' },
    )
    expect(result.exitCode).toBe(1)
    expect(requests).toEqual([])
    expect(result.stderr).toContain('--body 与 --body-file 不能同时使用')
  })

  it('rejects an out-of-range pr list limit before HTTP', async () => {
    const { result, requests } = await runWithJsonResponse(['pr', 'list', '--limit', '0'], {
      items: [],
    })
    expect(result.exitCode).toBe(1)
    expect(requests).toEqual([])
    expect(result.stderr).toContain('limit 必须是')
  })
})
