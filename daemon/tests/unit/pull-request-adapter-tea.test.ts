import { describe, expect, it, vi } from 'vitest'
import {
  createPullRequestAdapterRegistry,
  type PullRequestCommand,
  type PullRequestCommandResult,
  type ResolvedPullRequestUrl,
} from '../../src/services/pull-request-adapters'

const ref: ResolvedPullRequestUrl = {
  platform: 'gitea',
  host: 'gitea.example.com',
  repositoryPath: 'acme/mobile',
  number: 42,
  canonicalUrl: 'https://gitea.example.com/acme/mobile/pulls/42',
}

const DETAIL = '/repos/acme/mobile/pulls/42'
const COMMITS = '/repos/acme/mobile/pulls/42/commits?limit=50&page=1'
const FILES = '/repos/acme/mobile/pulls/42/files?limit=50&page=1'
const STATUS = '/repos/acme/mobile/commits/abc123/status'
const REPO = '/repos/acme/mobile'
const MERGE = '/repos/acme/mobile/pulls/42/merge'

function detail(overrides: Record<string, unknown> = {}) {
  return {
    title: 'Add feature',
    state: 'open',
    merged: false,
    draft: false,
    mergeable: true,
    user: { login: 'alice' },
    head: { ref: 'feature/x', sha: 'abc123' },
    base: { ref: 'main' },
    merge_base: 'abc000',
    updated_at: '2026-09-21T00:00:00Z',
    changed_files: 2,
    additions: 10,
    deletions: 3,
    ...overrides,
  }
}

function ok(body: unknown): PullRequestCommandResult {
  const text = JSON.stringify(body)
  return {
    succeeded: true,
    exit_code: 0,
    raw_stdout: text,
    stdout: text,
    stderr: 'HTTP/1.1 200 OK',
    diagnostic: null,
  }
}

function okWithHeaders(body: unknown, headers: Record<string, string>): PullRequestCommandResult {
  const result = ok(body)
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
  return { ...result, stderr: [result.stderr, ...lines].join('\n') }
}

function fail(status: number): PullRequestCommandResult {
  const diagnostic = `HTTP/1.1 ${status} Error`
  return {
    succeeded: false,
    exit_code: 1,
    stdout: '',
    stderr: diagnostic,
    diagnostic,
    failure_reason: 'unknown',
  }
}

/** Mimics `tea api` on HTTP errors: process exits 0, body is the API error JSON. */
function httpError(
  status: number,
  body: unknown = { message: `HTTP ${status}` },
): PullRequestCommandResult {
  const text = JSON.stringify(body)
  return {
    succeeded: true,
    exit_code: 0,
    raw_stdout: text,
    stdout: text,
    stderr: `HTTP/1.1 ${status} Error`,
    diagnostic: null,
  }
}

function build(
  script: Record<string, PullRequestCommandResult>,
  teaLogin: (host: string) => Promise<string | null> = async () => 'example',
  teaCwd?: () => Promise<string>,
) {
  const calls: string[][] = []
  const cwds: (string | undefined)[] = []
  const command: PullRequestCommand = async (tool, args, options) => {
    calls.push([tool, ...args])
    cwds.push(options?.cwd)
    const endpoint = args[args.length - 1] as string
    // 合并前会读仓库设置；默认按平台默认 merge，需要别的值就在脚本里显式给 REPO。
    const result =
      script[endpoint] ?? (endpoint === REPO ? ok({ default_merge_style: 'merge' }) : undefined)
    if (!result) throw new Error(`unexpected endpoint: ${endpoint}`)
    return result
  }
  const registry = createPullRequestAdapterRegistry({ command, teaLogin, teaCwd })
  const resolved = registry.resolve(ref)
  if (!resolved) throw new Error('gitea adapter not registered')
  return { calls, cwds, adapter: resolved.adapter }
}

async function settleWithFakeTimers<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const promise = run()
    await vi.advanceTimersByTimeAsync(10_000)
    return await promise
  } finally {
    vi.useRealTimers()
  }
}

describe('TeaPullRequestAdapter', () => {
  it('maps an open mergeable PR with CI success and change summary via tea api', async () => {
    const { adapter, calls } = build({
      [DETAIL]: ok(detail()),
      [COMMITS]: ok([{}, {}]),
      [FILES]: ok([
        { status: 'changed', deletions: 3 },
        { status: 'deleted', deletions: 0 },
      ]),
      [STATUS]: ok({ state: 'success', total_count: 1 }),
    })

    const snapshot = await adapter.view(ref)

    expect(snapshot).toMatchObject({
      title: 'Add feature',
      state: 'open',
      author: 'alice',
      isDraft: false,
      mergeable: true,
      mergeState: 'mergeable',
      head: { label: 'feature/x', sha: 'abc123' },
      base: { label: 'main' },
    })
    expect(snapshot.mergeConditions).toEqual([{ level: 'success', text: 'CI 已通过' }])
    expect(snapshot.changeSummary).toEqual({
      status: 'available',
      commitCount: 2,
      changedFileCount: 2,
      deletedFileCount: 1,
      addedLineCount: 10,
      deletedLineCount: 3,
      lowerBoundFields: [],
    })
    // login name comes from the injected resolver; token is never handled here
    expect(calls[0]).toEqual(['tea', 'api', '--include', '--login', 'example', DETAIL])
  })

  it('prefers head.label so a deleted source branch still shows its branch name', async () => {
    const { adapter } = build({
      [DETAIL]: ok(
        detail({ head: { ref: 'refs/pull/42/head', label: 'feature/x', sha: 'abc123' } }),
      ),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: ok({ state: 'pending', total_count: 0 }),
    })

    const snapshot = await adapter.view(ref)

    expect(snapshot.head).toEqual({ label: 'feature/x', sha: 'abc123' })
  })

  it('derives change stats from the files page when Gitea omits the detail counts (AGit flow)', async () => {
    const { adapter } = build({
      [DETAIL]: ok(
        detail({ changed_files: undefined, additions: undefined, deletions: undefined }),
      ),
      [COMMITS]: ok([{}, {}]),
      [FILES]: ok([
        { status: 'changed', additions: 10, deletions: 3 },
        { status: 'deleted', additions: 0, deletions: 7 },
      ]),
      [STATUS]: ok({ state: 'success', total_count: 1 }),
    })

    const snapshot = await adapter.view(ref)

    expect(snapshot.changeSummary).toEqual({
      status: 'available',
      commitCount: 2,
      changedFileCount: 2,
      deletedFileCount: 1,
      addedLineCount: 10,
      deletedLineCount: 10,
      lowerBoundFields: [],
    })
  })

  it('marks file-derived change stats as lower bounds when the files page is full', async () => {
    const { adapter } = build({
      [DETAIL]: ok(
        detail({ changed_files: undefined, additions: undefined, deletions: undefined }),
      ),
      [COMMITS]: ok([{}]),
      [FILES]: ok(
        Array.from({ length: 50 }, () => ({ status: 'renamed', additions: 1, deletions: 0 })),
      ),
      [STATUS]: ok({ state: '', total_count: 0 }),
    })

    const snapshot = await adapter.view(ref)

    expect(snapshot.changeSummary).toEqual({
      status: 'available',
      commitCount: 1,
      changedFileCount: 50,
      deletedFileCount: 0,
      addedLineCount: 50,
      deletedLineCount: 0,
      lowerBoundFields: [
        'changedFileCount',
        'deletedFileCount',
        'addedLineCount',
        'deletedLineCount',
      ],
    })
  })

  it('uses the files X-Total-Count header as the exact changed-file count', async () => {
    const { adapter } = build({
      [DETAIL]: ok(
        detail({ changed_files: undefined, additions: undefined, deletions: undefined }),
      ),
      [COMMITS]: ok([{}]),
      [FILES]: okWithHeaders(
        Array.from({ length: 50 }, () => ({ status: 'changed', additions: 1, deletions: 0 })),
        { 'X-Total-Count': '60' },
      ),
      [STATUS]: ok({ state: '', total_count: 0 }),
    })

    const snapshot = await adapter.view(ref)

    expect(snapshot.changeSummary).toEqual({
      status: 'available',
      commitCount: 1,
      changedFileCount: 60,
      deletedFileCount: 0,
      addedLineCount: 50,
      deletedLineCount: 0,
      lowerBoundFields: ['deletedFileCount', 'addedLineCount', 'deletedLineCount'],
    })
  })

  it('maps draft to blocked with a blocking condition', async () => {
    const { adapter } = build({
      [DETAIL]: ok(detail({ draft: true, mergeable: false })),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: ok({ state: '', total_count: 0 }),
    })
    const snapshot = await adapter.view(ref)
    expect(snapshot.mergeState).toBe('blocked')
    expect(snapshot.mergeable).toBe(false)
    expect(snapshot.mergeConditions).toContainEqual({
      level: 'blocking',
      text: '该变更仍是草稿',
      action: 'handle',
    })
  })

  it('maps non-mergeable to blocked without claiming a conflict', async () => {
    const { adapter, calls } = build({
      [DETAIL]: ok(detail({ mergeable: false })),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: ok({ state: '', total_count: 0 }),
    })
    const snapshot = await settleWithFakeTimers(() => adapter.view(ref))
    expect(snapshot.mergeState).toBe('blocked')
    expect(snapshot.mergeConditions).toContainEqual({
      level: 'blocking',
      text: '平台判定暂不可合并',
      action: 'handle',
    })
    // A persistently non-mergeable PR is confirmed once and then returned.
    expect(calls.filter((call) => call[call.length - 1] === DETAIL)).toHaveLength(3)
  })

  it('marks a PR without a merge base as blocked even when Gitea reports mergeable', async () => {
    const { adapter } = build({
      [DETAIL]: ok(detail({ merge_base: '' })),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: ok({ state: '', total_count: 0 }),
    })
    const snapshot = await settleWithFakeTimers(() => adapter.view(ref))
    expect(snapshot.mergeable).toBe(false)
    expect(snapshot.mergeState).toBe('blocked')
    expect(snapshot.mergeConditions).toContainEqual({
      level: 'blocking',
      text: '该变更与目标分支没有共同历史，无法合并；需要基于目标分支重新提交',
      action: 'handle',
    })
  })

  it('does not claim unrelated histories while Gitea is still checking', async () => {
    const { adapter } = build({
      [DETAIL]: ok(detail({ mergeable: false, merge_base: '' })),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: ok({ state: '', total_count: 0 }),
    })
    const snapshot = await settleWithFakeTimers(() => adapter.view(ref))
    expect(snapshot.mergeState).toBe('blocked')
    expect(snapshot.mergeConditions).toContainEqual({
      level: 'blocking',
      text: '平台判定暂不可合并',
      action: 'handle',
    })
    expect(snapshot.mergeConditions.some((c) => c.text.includes('没有共同历史'))).toBe(false)
  })

  it('re-reads a transient Gitea mergeable flag until it settles', async () => {
    let detailCalls = 0
    const registry = createPullRequestAdapterRegistry({
      command: async (_tool, args) => {
        const endpoint = args[args.length - 1] as string
        if (endpoint === DETAIL) {
          detailCalls += 1
          return ok(detail({ mergeable: detailCalls > 1 }))
        }
        if (endpoint === COMMITS) return ok([])
        if (endpoint === FILES) return ok([])
        if (endpoint === STATUS) return ok({ state: '', total_count: 0 })
        throw new Error(`unexpected endpoint: ${endpoint}`)
      },
      teaLogin: async () => 'example',
    })
    const resolved = registry.resolve(ref)
    if (!resolved) throw new Error('gitea adapter not registered')
    const snapshot = await settleWithFakeTimers(() => resolved.adapter.view(resolved.ref))
    expect(snapshot).toMatchObject({ mergeable: true, mergeState: 'mergeable' })
    expect(detailCalls).toBe(2)
  })

  it('maps merged/closed to terminal with no conditions', async () => {
    const { adapter } = build({
      [DETAIL]: ok(detail({ state: 'closed', merged: true })),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: ok({ state: '', total_count: 0 }),
    })
    const snapshot = await adapter.view(ref)
    expect(snapshot.state).toBe('merged')
    expect(snapshot.mergeState).toBe('terminal')
    expect(snapshot.mergeConditions).toEqual([])
  })

  it('maps a missing mergeable flag to checking', async () => {
    const { adapter, calls } = build({
      [DETAIL]: ok(detail({ mergeable: null })),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: ok({ state: '', total_count: 0 }),
    })
    const snapshot = await settleWithFakeTimers(() => adapter.view(ref))
    expect(snapshot.mergeState).toBe('checking')
    expect(snapshot.mergeConditions).toContainEqual({
      level: 'pending',
      text: '平台正在检查是否可合并',
    })
    expect(calls.filter((call) => call[call.length - 1] === DETAIL)).toHaveLength(3)
  })

  it('downgrades failed CI to a warning when the PR is mergeable', async () => {
    const { adapter } = build({
      [DETAIL]: ok(detail()),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: ok({ state: 'failure', total_count: 1 }),
    })
    const snapshot = await adapter.view(ref)
    expect(snapshot.mergeConditions).toContainEqual({
      level: 'warning',
      text: 'CI 未通过',
      action: 'fix_ci',
    })
  })

  it('adds no CI condition when the commit has no statuses (state=pending, total_count=0)', async () => {
    const { adapter } = build({
      [DETAIL]: ok(detail()),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: ok({ state: 'pending', total_count: 0 }),
    })
    const snapshot = await adapter.view(ref)
    expect(snapshot.mergeConditions.some((c) => c.text.includes('CI'))).toBe(false)
  })

  it('reports CI status unavailable as a warning when the status call fails', async () => {
    const { adapter } = build({
      [DETAIL]: ok(detail()),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: fail(500),
    })
    const snapshot = await adapter.view(ref)
    expect(snapshot.mergeConditions).toContainEqual({ level: 'warning', text: 'CI 状态暂不可用' })
  })

  it('maps a 401 detail response to unauthenticated', async () => {
    const { adapter } = build({ [DETAIL]: fail(401) })
    await expect(adapter.view(ref)).rejects.toMatchObject({ reason: 'unauthenticated' })
  })

  it('maps an exit-0 HTTP 404 to not_found (tea api does not fail the process)', async () => {
    const { adapter } = build({ [DETAIL]: httpError(404) })
    await expect(adapter.view(ref)).rejects.toMatchObject({ reason: 'not_found' })
  })

  it('keeps rate limiting and server failures as unavailable, not not_found', async () => {
    for (const status of [429, 500, 503]) {
      const { adapter } = build({ [DETAIL]: httpError(status) })
      await expect(adapter.view(ref)).rejects.toMatchObject({ reason: 'unavailable' })
    }
  })

  it('maps an exit-0 HTTP 401 to unauthenticated', async () => {
    const { adapter } = build({ [DETAIL]: httpError(401) })
    await expect(adapter.view(ref)).rejects.toMatchObject({ reason: 'unauthenticated' })
  })

  it('refuses to call tea when no login matches the host', async () => {
    const { adapter, calls } = build({ [DETAIL]: fail(401) }, async () => null)
    await expect(adapter.view(ref)).rejects.toMatchObject({ reason: 'unauthenticated' })
    expect(calls).toHaveLength(0)
  })

  it('runs tea inside the provided git working directory', async () => {
    const { adapter, cwds } = build(
      {
        [DETAIL]: ok(detail()),
        [COMMITS]: ok([]),
        [FILES]: ok([]),
        [STATUS]: ok({ state: '', total_count: 0 }),
      },
      async () => 'example',
      async () => '/scratch/repo',
    )
    await adapter.view(ref)
    expect(cwds[0]).toBe('/scratch/repo')
  })

  it('returns status with the base branch', async () => {
    const { adapter } = build({ [DETAIL]: ok(detail()) })
    await expect(adapter.status(ref)).resolves.toEqual({ state: 'open', base: { label: 'main' } })
  })

  it('merges through tea api -X POST -d and treats merged!==false as success', async () => {
    const { adapter, calls } = build({ [MERGE]: ok({ merged: true }) })
    const result = await adapter.merge(ref)
    expect(result).toMatchObject({ succeeded: true, exit_code: 0 })
    expect(calls[0]).toEqual(['tea', 'api', '--include', '--login', 'example', REPO])
    expect(calls[1]).toEqual([
      'tea',
      'api',
      '--include',
      '--login',
      'example',
      '-X',
      'POST',
      '-d',
      '{"Do":"merge","delete_branch_after_merge":true}',
      MERGE,
    ])
  })

  it('follows the repository default merge style', async () => {
    for (const style of ['merge', 'squash', 'rebase', 'rebase-merge', 'fast-forward-only']) {
      const { adapter, calls } = build({
        [REPO]: ok({ default_merge_style: style }),
        [MERGE]: ok({ merged: true }),
      })
      await adapter.merge(ref)
      expect(calls.at(-1)?.at(-2)).toBe(
        JSON.stringify({ Do: style, delete_branch_after_merge: true }),
      )
    }
  })

  it('falls back to merge when Gitea omits default_merge_style', async () => {
    const { adapter, calls } = build({ [REPO]: ok({}), [MERGE]: ok({ merged: true }) })
    await adapter.merge(ref)
    expect(calls.at(-1)?.at(-2)).toBe('{"Do":"merge","delete_branch_after_merge":true}')
  })

  it('fails closed when the repository merge style is unknown or unreadable', async () => {
    const unknown = build({
      [REPO]: ok({ default_merge_style: 'octopus' }),
      [MERGE]: ok({ merged: true }),
    })
    await expect(unknown.adapter.merge(ref)).rejects.toMatchObject({ reason: 'invalid_output' })
    const unreadable = build({ [REPO]: fail(500) })
    await expect(unreadable.adapter.merge(ref)).rejects.toMatchObject({ reason: 'unavailable' })
  })

  it('treats merged=false as a rejected merge', async () => {
    const { adapter } = build({ [MERGE]: ok({ merged: false, message: 'not mergeable' }) })
    const result = await adapter.merge(ref)
    expect(result).toMatchObject({ succeeded: false, failure_reason: 'rejected' })
  })

  it('maps merge 409 to rejected and 401 to unauthenticated', async () => {
    await expect(build({ [MERGE]: fail(409) }).adapter.merge(ref)).resolves.toMatchObject({
      succeeded: false,
      failure_reason: 'rejected',
    })
    await expect(build({ [MERGE]: fail(401) }).adapter.merge(ref)).resolves.toMatchObject({
      succeeded: false,
      failure_reason: 'unauthenticated',
    })
  })

  it('surfaces the git reason from a merge error body without message', async () => {
    const { adapter } = build({
      [MERGE]: httpError(409, {
        Style: 'merge',
        StdOut: '',
        StdErr: 'fatal: refusing to merge unrelated histories\n',
      }),
    })
    await expect(adapter.merge(ref)).resolves.toMatchObject({
      succeeded: false,
      failure_reason: 'rejected',
      diagnostic: '该变更与目标分支没有共同历史，无法合并；需要基于目标分支重新提交',
    })
  })

  it('keeps other git merge errors verbatim', async () => {
    const { adapter } = build({
      [MERGE]: httpError(409, {
        Style: 'merge',
        StdOut: '',
        StdErr: 'fatal: another git failure\n',
      }),
    })
    await expect(adapter.merge(ref)).resolves.toMatchObject({
      diagnostic: 'fatal: another git failure',
    })
  })

  it('explains a 409 without body via the PR merge_base', async () => {
    const { adapter, calls } = build({
      [MERGE]: httpError(409, {}),
      [DETAIL]: ok(detail({ merge_base: '' })),
    })
    await expect(adapter.merge(ref)).resolves.toMatchObject({
      succeeded: false,
      failure_reason: 'rejected',
      diagnostic: '该变更与目标分支没有共同历史，无法合并；需要基于目标分支重新提交',
    })
    expect(calls.map((call) => call.at(-1))).toContain(DETAIL)
  })

  it('keeps an empty 409 opaque when the PR has a merge base', async () => {
    const { adapter } = build({
      [MERGE]: httpError(409, {}),
      [DETAIL]: ok(detail({ merge_base: 'abc123' })),
    })
    await expect(adapter.merge(ref)).resolves.toMatchObject({
      succeeded: false,
      failure_reason: 'rejected',
      diagnostic: null,
    })
  })

  it('maps an exit-0 HTTP 405 merge to rejected', async () => {
    await expect(build({ [MERGE]: httpError(405) }).adapter.merge(ref)).resolves.toMatchObject({
      succeeded: false,
      failure_reason: 'rejected',
    })
  })

  it('maps the pull request body and closes it with a PATCH', async () => {
    const { adapter, calls } = build({
      [DETAIL]: ok(detail({ body: 'Gitea body' })),
      [COMMITS]: ok([]),
      [FILES]: ok([]),
      [STATUS]: ok({ state: '', total_count: 0 }),
    })
    const snapshot = await adapter.view(ref)
    expect(snapshot.body).toBe('Gitea body')
    await expect(adapter.close(ref)).resolves.toMatchObject({ succeeded: true })
    expect(calls).toContainEqual([
      'tea',
      'api',
      '--include',
      '--login',
      'example',
      '-X',
      'PATCH',
      '-d',
      '{"state":"closed"}',
      DETAIL,
    ])
  })

  it('updates title and body with one PATCH', async () => {
    const { adapter, calls } = build({ [DETAIL]: ok(detail()) })
    await expect(adapter.update(ref, { title: 'T', body: 'B' })).resolves.toMatchObject({
      succeeded: true,
    })
    expect(calls).toContainEqual([
      'tea',
      'api',
      '--include',
      '--login',
      'example',
      '-X',
      'PATCH',
      '-d',
      '{"title":"T","body":"B"}',
      DETAIL,
    ])
  })

  it('normalizes an exit-0 HTTP 403 PATCH to unauthenticated', async () => {
    const { adapter } = build({ [DETAIL]: httpError(403) })
    await expect(adapter.close(ref)).resolves.toMatchObject({
      succeeded: false,
      failure_reason: 'unauthenticated',
    })
  })

  it('marks commit/file counts as lower bounds when the page is full', async () => {
    const { adapter, calls } = build({
      [DETAIL]: ok(detail({ changed_files: 60 })),
      [COMMITS]: ok(Array.from({ length: 50 }, () => ({}))),
      [FILES]: ok(Array.from({ length: 50 }, () => ({ status: 'changed' }))),
      [STATUS]: ok({ state: '', total_count: 0 }),
    })
    const snapshot = await adapter.view(ref)
    expect(snapshot.changeSummary).toMatchObject({
      status: 'available',
      commitCount: 50,
      changedFileCount: 60,
      lowerBoundFields: ['commitCount', 'deletedFileCount'],
    })
    // files/commits 固定 limit=50：该接口不含 patch，50 条元数据远小于 CLI 1MB 上限。
    expect(calls).toContainEqual(['tea', 'api', '--include', '--login', 'example', FILES])
    expect(calls).toContainEqual(['tea', 'api', '--include', '--login', 'example', COMMITS])
  })
})
