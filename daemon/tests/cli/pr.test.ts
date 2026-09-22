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
})
