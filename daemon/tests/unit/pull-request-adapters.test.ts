import { describe, expect, it, vi } from 'vitest'
import { classifyFailure } from '../../src/services/pull-request-adapter-utils.js'
import {
  createPullRequestAdapterRegistry,
  type PullRequestBodyReadResult,
  type PullRequestCommandResult,
  type ResolvedPullRequestUrl,
  runPullRequestCommand,
} from '../../src/services/pull-request-adapters.js'

// The daemon no longer parses URLs; these are the resolved refs the Server sends.
const REFS: Record<string, ResolvedPullRequestUrl> = {
  'https://github.com/acme/mobile/pull/42': {
    platform: 'github',
    host: 'github.com',
    repositoryPath: 'acme/mobile',
    number: 42,
    canonicalUrl: 'https://github.com/acme/mobile/pull/42',
  },
  'https://github.com/acme/mobile/pull/42?tab=checks#top': {
    platform: 'github',
    host: 'github.com',
    repositoryPath: 'acme/mobile',
    number: 42,
    canonicalUrl: 'https://github.com/acme/mobile/pull/42',
  },
  'https://github.com/acme/app/pull/42': {
    platform: 'github',
    host: 'github.com',
    repositoryPath: 'acme/app',
    number: 42,
    canonicalUrl: 'https://github.com/acme/app/pull/42',
  },
  'https://gitlab.example.test/acme/app/-/merge_requests/42': {
    platform: 'gitlab',
    host: 'gitlab.example.test',
    repositoryPath: 'acme/app',
    number: 42,
    canonicalUrl: 'https://gitlab.example.test/acme/app/-/merge_requests/42',
  },
  'https://gitlab.example.test/group/sub/project/-/merge_requests/17?view=parallel': {
    platform: 'gitlab',
    host: 'gitlab.example.test',
    repositoryPath: 'group/sub/project',
    number: 17,
    canonicalUrl: 'https://gitlab.example.test/group/sub/project/-/merge_requests/17',
  },
  'https://gitlab.com/acme/mobile/-/merge_requests/42': {
    platform: 'gitlab',
    host: 'gitlab.com',
    repositoryPath: 'acme/mobile',
    number: 42,
    canonicalUrl: 'https://gitlab.com/acme/mobile/-/merge_requests/42',
  },
  'https://gitee.com/acme/mobile/pulls/42': {
    platform: 'gitee',
    host: 'gitee.com',
    repositoryPath: 'acme/mobile',
    number: 42,
    canonicalUrl: 'https://gitee.com/acme/mobile/pulls/42',
  },
  'https://gitee.com/acme/mobile/pulls/42?tab=files#top': {
    platform: 'gitee',
    host: 'gitee.com',
    repositoryPath: 'acme/mobile',
    number: 42,
    canonicalUrl: 'https://gitee.com/acme/mobile/pulls/42',
  },
}

function refFromUrl(url: string): ResolvedPullRequestUrl {
  const ref = REFS[url]
  if (!ref) throw new Error(`No pull request ref fixture for ${url}`)
  return ref
}

const success: PullRequestCommandResult = {
  succeeded: true,
  exit_code: 0,
  stdout: '',
  stderr: '',
  diagnostic: null,
}

/**
 * Runs a view under fake timers so the bounded transient re-read does not make
 * the suite wait the real 1.2s per attempt.
 */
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

const githubViewJson = (overrides: Record<string, unknown>) =>
  JSON.stringify({
    title: 'Transient',
    state: 'OPEN',
    author: { login: 'code1' },
    isDraft: false,
    headRefName: 'feature',
    headRefOid: 'abc1234',
    baseRefName: 'main',
    updatedAt: '2026-07-31T00:00:00Z',
    reviewDecision: '',
    mergeable: 'UNKNOWN',
    mergeStateStatus: 'UNKNOWN',
    statusCheckRollup: [],
    ...overrides,
  })

describe('pull request adapter registry', () => {
  it('keeps GitHub view argv and JSON mapping inside the selected adapter', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (binary, args) => {
        calls.push({ binary, args })
        if (args[1] === 'view') {
          return {
            ...success,
            stdout: JSON.stringify({
              title: 'Adapter view',
              body: 'Adapter body',
              state: 'OPEN',
              author: { login: 'octocat' },
              isDraft: false,
              headRefName: 'feature',
              headRefOid: 'abc123',
              baseRefName: 'main',
              updatedAt: '2026-07-31T00:00:00Z',
              reviewDecision: 'APPROVED',
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              statusCheckRollup: [],
            }),
          }
        }
        if (args[0] === 'api' && args[1] === 'repos/acme/mobile/pulls/42') {
          return {
            ...success,
            stdout: JSON.stringify({ commits: 2, changed_files: 5, additions: 72, deletions: 9 }),
          }
        }
        if (args[0] === 'api' && args[1]?.endsWith('/files?per_page=100&page=1')) {
          return {
            ...success,
            stdout: JSON.stringify([
              { filename: 'removed.ts', status: 'removed' },
              { filename: 'changed.ts', status: 'modified' },
            ]),
          }
        }
        return { ...success, stdout: JSON.stringify({ behind_by: 2 }) }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      title: 'Adapter view',
      body: 'Adapter body',
      state: 'open',
      author: 'octocat',
      mergeable: true,
      mergeState: 'mergeable',
      changeSummary: {
        status: 'available',
        commitCount: 2,
        changedFileCount: 5,
        deletedFileCount: 1,
        addedLineCount: 72,
        deletedLineCount: 9,
        lowerBoundFields: ['deletedFileCount'],
      },
      mergeConditions: [
        {
          level: 'warning',
          text: '源分支落后 main 2 个提交',
          action: 'update',
        },
        {
          level: 'success',
          text: '审查已通过',
        },
      ],
    })
    expect(calls.find((call) => call.args[0] === 'pr' && call.args[1] === 'view')).toMatchObject({
      binary: 'gh',
      args: ['pr', 'view', 'https://github.com/acme/mobile/pull/42', '--json', expect.any(String)],
    })
  })

  it('projects GitHub statistics through --jq so large PR responses stay under the CLI output cap', async () => {
    const calls: Array<string[]> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) => {
        calls.push(args)
        if (args[1] === 'view') {
          return {
            ...success,
            stdout: githubViewJson({
              title: 'Large PR',
              author: { login: 'code1' },
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              reviewDecision: 'APPROVED',
              statusCheckRollup: [],
            }),
          }
        }
        if (args[0] === 'api' && args[1] === 'repos/acme/mobile/pulls/42') {
          return {
            ...success,
            stdout: JSON.stringify({ commits: 1, changed_files: 300, additions: 10, deletions: 5 }),
          }
        }
        if (args[0] === 'api' && args[1]?.endsWith('/files?per_page=100&page=1')) {
          return { ...success, stdout: JSON.stringify([{ status: 'removed' }]) }
        }
        return { ...success, stdout: JSON.stringify({ behind_by: 0 }) }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await resolved?.adapter.view(resolved.ref)

    const apiCalls = calls.filter((args) => args[0] === 'api')
    expect(apiCalls.find((args) => args[1] === 'repos/acme/mobile/pulls/42')).toEqual([
      'api',
      'repos/acme/mobile/pulls/42',
      '--jq',
      '{changed_files, commits, additions, deletions}',
    ])
    expect(apiCalls.find((args) => args[1]?.endsWith('/files?per_page=100&page=1'))).toEqual([
      'api',
      'repos/acme/mobile/pulls/42/files?per_page=100&page=1',
      '--jq',
      '[.[] | {status}]',
    ])
    expect(apiCalls.find((args) => args[1]?.includes('/compare/'))).toEqual([
      'api',
      'repos/acme/mobile/compare/main...feature',
      '--jq',
      '{behind_by}',
    ])
  })

  it('rejects a successful GitHub command that omits required snapshot fields', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) =>
        args[1] === 'view'
          ? { ...success, stdout: JSON.stringify({ state: 'OPEN' }) }
          : { ...success, stdout: JSON.stringify({ behind_by: 0 }) },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await expect(resolved?.adapter.view(resolved.ref)).rejects.toMatchObject({
      reason: 'invalid_output',
    })
  })

  it('keeps GitHub small-PR statistics exact when the first page is complete', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) => {
        if (args[1] === 'view') {
          return {
            ...success,
            stdout: JSON.stringify({
              title: 'Small PR',
              state: 'OPEN',
              author: { login: 'code1' },
              isDraft: false,
              headRefName: 'feature',
              headRefOid: 'abc1234',
              baseRefName: 'main',
              updatedAt: '2026-07-31T00:00:00Z',
              reviewDecision: 'APPROVED',
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              statusCheckRollup: [],
            }),
          }
        }
        if (args[1]?.includes('/files?')) {
          return {
            ...success,
            stdout: JSON.stringify([
              { filename: 'removed.ts', status: 'removed' },
              { filename: 'changed.ts', status: 'modified' },
            ]),
          }
        }
        if (args[1]?.includes('/compare/'))
          return { ...success, stdout: JSON.stringify({ behind_by: 0 }) }
        return {
          ...success,
          stdout: JSON.stringify({ commits: 2, changed_files: 2, additions: 72, deletions: 9 }),
        }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      changeSummary: {
        status: 'available',
        commitCount: 2,
        changedFileCount: 2,
        deletedFileCount: 1,
        addedLineCount: 72,
        deletedLineCount: 9,
        lowerBoundFields: [],
      },
    })
  })

  it('keeps GitHub core status when its statistics API fails', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) => {
        if (args[1] === 'view') {
          return {
            ...success,
            stdout: JSON.stringify({
              title: 'GitHub core survives',
              state: 'OPEN',
              author: { login: 'code1' },
              isDraft: false,
              headRefName: 'feature',
              headRefOid: 'abc1234',
              baseRefName: 'main',
              updatedAt: '2026-07-31T00:00:00Z',
              reviewDecision: 'APPROVED',
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              statusCheckRollup: [],
            }),
          }
        }
        if (args[1]?.includes('/compare/'))
          return { ...success, stdout: JSON.stringify({ behind_by: 0 }) }
        return { ...success, succeeded: false, diagnostic: '503 Service Unavailable' }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      title: 'GitHub core survives',
      mergeState: 'mergeable',
      changeSummary: {
        status: 'unavailable',
        reason: 'GitHub 变更统计失败：503 Service Unavailable',
      },
    })
  })

  it('preserves an unrecognized GitHub merge state in the invalid output diagnostic', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) =>
        args[1] === 'view'
          ? {
              ...success,
              stdout: JSON.stringify({
                title: 'Future GitHub state',
                state: 'OPEN',
                author: { login: 'code1' },
                isDraft: false,
                headRefName: 'feature',
                headRefOid: 'abc1234',
                baseRefName: 'main',
                updatedAt: '2026-07-31T00:00:00Z',
                reviewDecision: '',
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'FUTURE_STATUS',
                statusCheckRollup: [],
              }),
            }
          : { ...success, stdout: JSON.stringify({ behind_by: 0 }) },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await expect(resolved?.adapter.view(resolved.ref)).rejects.toMatchObject({
      reason: 'invalid_output',
      message: expect.stringContaining('FUTURE_STATUS'),
    })
  })

  it('keeps GitHub BEHIND actionable when the optional compare request fails', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) => {
        if (args[1] === 'view') {
          return {
            ...success,
            stdout: JSON.stringify({
              title: 'Behind base',
              state: 'OPEN',
              author: { login: 'code1' },
              isDraft: false,
              headRefName: 'feature',
              headRefOid: 'abc1234',
              baseRefName: 'main',
              updatedAt: '2026-07-31T00:00:00Z',
              reviewDecision: 'REVIEW_REQUIRED',
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'BEHIND',
              statusCheckRollup: [],
            }),
          }
        }
        if (args[1]?.includes('/compare/')) {
          return { ...success, succeeded: false, diagnostic: 'compare unavailable' }
        }
        if (args[1]?.includes('/files?')) return { ...success, stdout: '[]' }
        return {
          ...success,
          stdout: JSON.stringify({ commits: 2, changed_files: 5, additions: 72, deletions: 9 }),
        }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeable: false,
      mergeState: 'blocked',
      mergeConditions: expect.arrayContaining([
        { level: 'blocking', text: '源分支需要更新', action: 'update' },
      ]),
    })
  })

  it('prioritizes an explicit GitHub conflict over a transient unknown flag', async () => {
    let viewCalls = 0
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) => {
        if (args[1] === 'view') {
          viewCalls += 1
          return {
            ...success,
            stdout: JSON.stringify({
              title: 'Conflict',
              state: 'OPEN',
              author: { login: 'code1' },
              isDraft: false,
              headRefName: 'feature',
              headRefOid: 'abc1234',
              baseRefName: 'main',
              updatedAt: '2026-07-31T00:00:00Z',
              reviewDecision: '',
              mergeable: 'UNKNOWN',
              mergeStateStatus: 'DIRTY',
              statusCheckRollup: [],
            }),
          }
        }
        if (args[1]?.includes('/files?')) return { ...success, stdout: '[]' }
        return {
          ...success,
          stdout: JSON.stringify({ commits: 2, changed_files: 5, additions: 72, deletions: 9 }),
        }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeable: false,
      mergeState: 'conflict',
    })
    expect(viewCalls).toBe(1)
  })

  it('re-reads a transient GitHub merge state until it settles', async () => {
    let viewCalls = 0
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) => {
        if (args[1] === 'view') {
          viewCalls += 1
          return {
            ...success,
            stdout:
              viewCalls === 1
                ? githubViewJson({})
                : githubViewJson({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }),
          }
        }
        if (args[1]?.includes('/files?')) return { ...success, stdout: '[]' }
        return {
          ...success,
          stdout: JSON.stringify({ commits: 2, changed_files: 5, additions: 72, deletions: 9 }),
        }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    const snapshot = await settleWithFakeTimers(() => resolved!.adapter.view(resolved!.ref))
    expect(snapshot).toMatchObject({ mergeable: true, mergeState: 'mergeable' })
    expect(viewCalls).toBe(2)
  })

  it('falls back to the first GitHub snapshot when a transient re-read fails', async () => {
    let viewCalls = 0
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) => {
        if (args[1] === 'view') {
          viewCalls += 1
          if (viewCalls > 1) return { ...success, succeeded: false, diagnostic: 'platform down' }
          return { ...success, stdout: githubViewJson({}) }
        }
        if (args[1]?.includes('/files?')) return { ...success, stdout: '[]' }
        return {
          ...success,
          stdout: JSON.stringify({ commits: 2, changed_files: 5, additions: 72, deletions: 9 }),
        }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    const snapshot = await settleWithFakeTimers(() => resolved!.adapter.view(resolved!.ref))
    expect(snapshot).toMatchObject({ mergeable: false, mergeState: 'checking' })
    expect(viewCalls).toBe(2)
  })

  it('keeps the last valid GitHub snapshot when a transient re-read is malformed', async () => {
    let viewCalls = 0
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) => {
        if (args[1] === 'view') {
          viewCalls += 1
          if (viewCalls > 1)
            return {
              ...success,
              stdout: githubViewJson({
                title: undefined,
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'CLEAN',
              }),
            }
          return { ...success, stdout: githubViewJson({}) }
        }
        if (args[1]?.includes('/files?')) return { ...success, stdout: '[]' }
        return {
          ...success,
          stdout: JSON.stringify({ commits: 2, changed_files: 5, additions: 72, deletions: 9 }),
        }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    const snapshot = await settleWithFakeTimers(() => resolved!.adapter.view(resolved!.ref))
    expect(snapshot).toMatchObject({ mergeable: false, mergeState: 'checking' })
    expect(viewCalls).toBe(2)
  })

  it('executes the provided GitHub canonical ref with the repository merge method', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: (tool) => (tool === 'gh' ? 'gh' : null),
      command: async (binary, args) => {
        calls.push({ binary, args })
        if (args[0] === 'api')
          return jsonSuccess({
            allow_merge_commit: true,
            allow_squash_merge: true,
            allow_rebase_merge: true,
          })
        return success
      },
    })

    const resolved = registry.resolve(
      refFromUrl('https://github.com/acme/mobile/pull/42?tab=checks#top'),
    )
    expect(resolved?.ref.canonicalUrl).toBe('https://github.com/acme/mobile/pull/42')

    await expect(resolved?.adapter.merge(resolved.ref)).resolves.toEqual(success)
    expect(calls).toEqual([
      {
        binary: 'gh',
        args: [
          'api',
          '--hostname',
          'github.com',
          'repos/acme/mobile',
          '--jq',
          '{allow_merge_commit,allow_squash_merge,allow_rebase_merge}',
        ],
      },
      {
        binary: 'gh',
        args: [
          'pr',
          'merge',
          'https://github.com/acme/mobile/pull/42',
          '--merge',
          '--repo',
          'github.com/acme/mobile',
          '--delete-branch',
        ],
      },
    ])
  })

  it('falls back to squash or rebase when merge commits are disabled', async () => {
    const run = async (settings: Record<string, boolean>) => {
      const calls: Array<{ binary: string; args: string[] }> = []
      const registry = createPullRequestAdapterRegistry({
        resolveBinary: () => 'gh',
        command: async (binary, args) => {
          calls.push({ binary, args })
          return args[0] === 'api' ? jsonSuccess(settings) : success
        },
      })
      const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
      await resolved?.adapter.merge(resolved.ref)
      return calls[1]?.args
    }

    await expect(run({ allow_squash_merge: true })).resolves.toContain('--squash')
    await expect(run({ allow_rebase_merge: true, allow_squash_merge: false })).resolves.toContain(
      '--rebase',
    )
  })

  it('fails closed when the repository allows no merge method', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) =>
        args[0] === 'api'
          ? jsonSuccess({
              allow_merge_commit: false,
              allow_squash_merge: false,
              allow_rebase_merge: false,
            })
          : success,
    })
    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await expect(resolved?.adapter.merge(resolved.ref)).rejects.toMatchObject({
      reason: 'rejected',
    })
  })

  it('retries the GitHub merge without --delete-branch when a merge queue forbids it', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    let mergeAttempts = 0
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: (tool) => (tool === 'gh' ? 'gh' : null),
      command: async (binary, args) => {
        calls.push({ binary, args })
        if (args[0] === 'api') return jsonSuccess({ allow_merge_commit: true })
        mergeAttempts += 1
        return mergeAttempts === 1
          ? {
              succeeded: false,
              exit_code: 1,
              stdout: '',
              stderr: 'Cannot use `-d` or `--delete-branch` when merge queue enabled',
              diagnostic: null,
              failure_reason: 'rejected',
            }
          : success
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await expect(resolved?.adapter.merge(resolved.ref)).resolves.toEqual(success)
    expect(calls).toEqual([
      {
        binary: 'gh',
        args: [
          'api',
          '--hostname',
          'github.com',
          'repos/acme/mobile',
          '--jq',
          '{allow_merge_commit,allow_squash_merge,allow_rebase_merge}',
        ],
      },
      {
        binary: 'gh',
        args: [
          'pr',
          'merge',
          'https://github.com/acme/mobile/pull/42',
          '--merge',
          '--repo',
          'github.com/acme/mobile',
          '--delete-branch',
        ],
      },
      {
        binary: 'gh',
        args: [
          'pr',
          'merge',
          'https://github.com/acme/mobile/pull/42',
          '--merge',
          '--repo',
          'github.com/acme/mobile',
        ],
      },
    ])
  })

  it('uses the GitLab iid, repository path, host environment, and disables auto merge', async () => {
    const calls: Array<{
      binary: string
      args: string[]
      options: { env?: NodeJS.ProcessEnv } | undefined
    }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: (tool) => (tool === 'glab' ? 'glab' : null),
      command: async (binary, args, options) => {
        calls.push({ binary, args, options })
        return success
      },
    })

    const resolved = registry.resolve(
      refFromUrl('https://gitlab.example.test/group/sub/project/-/merge_requests/17?view=parallel'),
    )
    await resolved?.adapter.merge(resolved.ref)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      binary: 'glab',
      args: [
        'mr',
        'merge',
        '17',
        '--repo',
        'group/sub/project',
        '--yes',
        '--auto-merge=false',
        '--remove-source-branch',
      ],
      options: {
        env: expect.objectContaining({ GITLAB_HOST: 'gitlab.example.test', NO_COLOR: '1' }),
      },
    })
  })

  it('re-reads a transient GitLab merge status until it settles', async () => {
    let viewCalls = 0
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'glab',
      command: async (_binary, args) => {
        if (args[0] !== 'mr') return { ...success, stdout: '[]' }
        viewCalls += 1
        return {
          ...success,
          stdout: JSON.stringify({
            title: 'Settling MR',
            description: 'Settling MR body',
            state: 'opened',
            author: { username: 'code1' },
            draft: false,
            source_branch: 'feature',
            sha: 'abc1234',
            target_branch: 'main',
            updated_at: '2026-07-31T00:00:00Z',
            detailed_merge_status: viewCalls === 1 ? 'preparing' : 'mergeable',
            has_conflicts: false,
            diverged_commits_count: 0,
            pipeline: null,
            changes_count: '0',
          }),
        }
      },
    })

    const resolved = registry.resolve(
      refFromUrl('https://gitlab.example.test/acme/app/-/merge_requests/42'),
    )
    const snapshot = await settleWithFakeTimers(() => resolved!.adapter.view(resolved!.ref))
    expect(snapshot).toMatchObject({
      body: 'Settling MR body',
      mergeable: true,
      mergeState: 'mergeable',
    })
    expect(viewCalls).toBe(2)
  })

  it('normalizes a long-lived GitLab approval block into one actionable condition', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'glab',
      command: async (_binary, args) => {
        if (args[0] !== 'mr') return { ...success, stdout: '[]' }
        return {
          ...success,
          stdout: JSON.stringify({
            title: 'Needs approval',
            state: 'opened',
            author: { username: 'code1' },
            draft: false,
            source_branch: 'feature',
            sha: 'abc1234',
            target_branch: 'main',
            updated_at: '2026-07-31T00:00:00Z',
            detailed_merge_status: 'not_approved',
            has_conflicts: false,
            diverged_commits_count: 0,
            pipeline: null,
            changes_count: '0',
          }),
        }
      },
    })

    const resolved = registry.resolve(
      refFromUrl('https://gitlab.example.test/acme/app/-/merge_requests/42'),
    )
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeable: false,
      mergeState: 'blocked',
      mergeConditions: [{ level: 'blocking', text: '尚未获得必要审批', action: 'handle' }],
    })
  })

  it('shows required and optional downstream pipeline states from GitLab bridges', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'glab',
      command: async (_binary, args) => {
        if (args[0] === 'mr') {
          return {
            ...success,
            stdout: JSON.stringify({
              title: 'Child pipelines',
              state: 'opened',
              author: { username: 'code1' },
              draft: false,
              source_branch: 'feature',
              sha: 'head-sha',
              target_branch: 'main',
              updated_at: '2026-07-31T00:00:00Z',
              detailed_merge_status: 'mergeable',
              has_conflicts: false,
              diverged_commits_count: 0,
              pipeline: { id: 51521, status: 'success', web_url: 'https://ci/51521' },
            }),
          }
        }
        if (args[1]?.includes('/pipelines/51521/bridges?')) {
          return {
            ...success,
            stdout: JSON.stringify([
              {
                name: 'required child',
                allow_failure: false,
                downstream_pipeline: {
                  status: 'success',
                  sha: 'head-sha',
                  web_url: 'https://ci/51522',
                },
              },
              {
                name: 'observation child',
                allow_failure: true,
                downstream_pipeline: {
                  status: 'failed',
                  sha: 'head-sha',
                  web_url: 'https://ci/51523',
                },
              },
            ]),
          }
        }
        if (args[1] === 'graphql') {
          return {
            ...success,
            stdout: JSON.stringify({
              data: {
                project: {
                  mergeRequest: {
                    commitCount: 1,
                    diffStatsSummary: { fileCount: 0, additions: 0, deletions: 0 },
                  },
                },
              },
            }),
          }
        }
        if (args[1]?.includes('/diffs?')) return { ...success, stdout: JSON.stringify([]) }
        return { ...success, stdout: JSON.stringify([]) }
      },
    })

    const resolved = registry.resolve(
      refFromUrl('https://gitlab.example.test/acme/app/-/merge_requests/42'),
    )
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeConditions: expect.arrayContaining([
        { level: 'success', text: 'CI required child：已通过', url: 'https://ci/51522' },
        {
          level: 'warning',
          text: '可选 CI observation child：失败',
          url: 'https://ci/51523',
          action: 'fix_ci',
        },
      ]),
    })
  })

  it('preserves an unrecognized GitLab merge state in the warning condition', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'glab',
      command: async (_binary, args) => {
        if (args[0] !== 'mr') return { ...success, stdout: '[]' }
        return {
          ...success,
          stdout: JSON.stringify({
            title: 'Future GitLab state',
            state: 'opened',
            author: { username: 'code1' },
            draft: false,
            source_branch: 'feature',
            sha: 'abc1234',
            target_branch: 'main',
            updated_at: '2026-07-31T00:00:00Z',
            detailed_merge_status: 'future_platform_state',
            has_conflicts: false,
            diverged_commits_count: 0,
            pipeline: null,
            changes_count: '0',
          }),
        }
      },
    })

    const resolved = registry.resolve(
      refFromUrl('https://gitlab.example.test/acme/app/-/merge_requests/42'),
    )
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeable: false,
      mergeState: 'unknown',
      mergeConditions: [
        {
          level: 'warning',
          text: '平台返回未识别的合并状态：future_platform_state',
        },
      ],
    })
  })

  it('uses GitLab aggregate GraphQL data and marks first-page deleted files as a lower bound', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'glab',
      command: async (binary, args) => {
        calls.push({ binary, args })
        if (args[1] === 'graphql') {
          return {
            ...success,
            stdout: JSON.stringify({
              data: {
                project: {
                  mergeRequest: {
                    commitCount: 7,
                    diffStatsSummary: { fileCount: 25, additions: 120, deletions: 30 },
                  },
                },
              },
            }),
          }
        }
        if (args[1]?.includes('/diffs?per_page=20&page=1')) {
          return {
            ...success,
            stdout: JSON.stringify([{ deleted_file: true }, { deleted_file: false }]),
          }
        }
        return {
          ...success,
          stdout: JSON.stringify({
            title: 'GitLab summary',
            state: 'opened',
            author: { username: 'code1' },
            draft: false,
            source_branch: 'feature',
            sha: 'abc1234',
            target_branch: 'main',
            updated_at: '2026-07-31T00:00:00Z',
            detailed_merge_status: 'mergeable',
            has_conflicts: false,
            diverged_commits_count: 0,
            changes_count: '5',
            pipeline: null,
          }),
        }
      },
    })

    const resolved = registry.resolve(
      refFromUrl('https://gitlab.example.test/acme/app/-/merge_requests/42'),
    )
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      changeSummary: {
        status: 'available',
        commitCount: 7,
        changedFileCount: 25,
        deletedFileCount: 1,
        addedLineCount: 120,
        deletedLineCount: 30,
        lowerBoundFields: ['deletedFileCount'],
      },
    })
    expect(calls).toHaveLength(3)
    const diffCalls = calls.filter((call) => call.args[1]?.includes('/diffs?'))
    expect(diffCalls).toHaveLength(1)
    // per_page 固定 20：GitLab 按文件折叠大 patch，单页响应有界，远小于 CLI 1MB 上限。
    expect(diffCalls[0]?.args).toEqual([
      'api',
      'projects/acme%2Fapp/merge_requests/42/diffs?per_page=20&page=1',
    ])
  })

  it('keeps GitLab core status when its statistics API fails', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'glab',
      command: async (_binary, args) => {
        if (args[0] === 'mr') {
          return {
            ...success,
            stdout: JSON.stringify({
              title: 'GitLab core survives',
              state: 'opened',
              author: { username: 'code1' },
              draft: false,
              source_branch: 'feature',
              sha: 'abc1234',
              target_branch: 'main',
              updated_at: '2026-07-31T00:00:00Z',
              detailed_merge_status: 'mergeable',
              has_conflicts: false,
              diverged_commits_count: 0,
              pipeline: null,
            }),
          }
        }
        return { ...success, succeeded: false, diagnostic: '500 Internal Server Error' }
      },
    })

    const resolved = registry.resolve(
      refFromUrl('https://gitlab.example.test/acme/app/-/merge_requests/42'),
    )
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      title: 'GitLab core survives',
      mergeState: 'mergeable',
      changeSummary: {
        status: 'unavailable',
        reason: 'GitLab 变更统计失败：500 Internal Server Error',
      },
    })
  })

  it('keeps GitLab small-MR statistics exact when the first page is complete', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'glab',
      command: async (_binary, args) => {
        if (args[1] === 'graphql') {
          return {
            ...success,
            stdout: JSON.stringify({
              data: {
                project: {
                  mergeRequest: {
                    commitCount: 2,
                    diffStatsSummary: { fileCount: 2, additions: 72, deletions: 9 },
                  },
                },
              },
            }),
          }
        }
        if (args[1]?.includes('/diffs?'))
          return {
            ...success,
            stdout: JSON.stringify([{ deleted_file: true }, { deleted_file: false }]),
          }
        return {
          ...success,
          stdout: JSON.stringify({
            title: 'Small GitLab MR',
            state: 'opened',
            author: { username: 'code1' },
            draft: false,
            source_branch: 'feature',
            sha: 'abc1234',
            target_branch: 'main',
            updated_at: '2026-07-31T00:00:00Z',
            detailed_merge_status: 'mergeable',
            has_conflicts: false,
            diverged_commits_count: 0,
            pipeline: null,
          }),
        }
      },
    })

    const resolved = registry.resolve(
      refFromUrl('https://gitlab.example.test/acme/app/-/merge_requests/42'),
    )
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      changeSummary: {
        status: 'available',
        commitCount: 2,
        changedFileCount: 2,
        deletedFileCount: 1,
        addedLineCount: 72,
        deletedLineCount: 9,
        lowerBoundFields: [],
      },
    })
  })

  it('returns a condition-free terminal snapshot regardless of stale merge fields', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'gh',
      command: async (_binary, args) => {
        if (args[1] === 'view') {
          return {
            ...success,
            stdout: JSON.stringify({
              title: 'Already merged',
              state: 'MERGED',
              author: { login: 'code1' },
              isDraft: false,
              headRefName: 'feature',
              headRefOid: 'abc1234',
              baseRefName: 'main',
              updatedAt: '2026-07-31T00:00:00Z',
              reviewDecision: 'CHANGES_REQUESTED',
              mergeable: 'UNKNOWN',
              mergeStateStatus: 'BLOCKED',
              statusCheckRollup: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }],
            }),
          }
        }
        if (args[1]?.includes('/files?')) return { ...success, stdout: '[]' }
        return {
          ...success,
          stdout: JSON.stringify({ commits: 2, changed_files: 5, additions: 72, deletions: 9 }),
        }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://github.com/acme/app/pull/42'))
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      state: 'merged',
      mergeable: false,
      mergeState: 'terminal',
      mergeConditions: [],
    })
  })

  it('maps Gitee comparison statistics into a platform-neutral snapshot', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: (tool) => (tool === 'mcporter' ? 'mcporter' : null),
      command: async (binary, args) => {
        calls.push({ binary, args })
        if (args[1] === 'gitee.get_pull_detail') {
          return jsonSuccess({
            title: 'Gitee adapter',
            state: 'open',
            user: { login: 'gitee-user' },
            draft: false,
            head: { label: 'feature/gitee', sha: 'head-sha' },
            base: { label: 'main', sha: 'base-sha' },
            updated_at: '2026-07-31T08:00:00+08:00',
            is_conflict: false,
            can_merge_check: false,
          })
        }
        if (args[1] === 'gitee.compare_branches_tags' && args[3]?.includes('"base":"base-sha"'))
          return jsonSuccess({
            commits: [{ sha: '1' }, { sha: '2' }],
            files: [
              { filename: 'removed.ts', status: 'removed', additions: 0, deletions: 4 },
              { filename: 'changed.ts', status: 'modified', additions: 72, deletions: 5 },
            ],
            truncated: false,
          })
        return jsonSuccess({ commits: [{ sha: '1' }, { sha: '2' }], truncated: false })
      },
    })

    const resolved = registry.resolve(refFromUrl('https://gitee.com/acme/mobile/pulls/42'))
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toEqual({
      title: 'Gitee adapter',
      body: null,
      state: 'open',
      author: 'gitee-user',
      isDraft: false,
      head: { label: 'feature/gitee', sha: 'head-sha' },
      base: { label: 'main' },
      updatedAt: Date.parse('2026-07-31T08:00:00+08:00'),
      mergeable: true,
      mergeState: 'mergeable',
      changeSummary: {
        status: 'available',
        commitCount: 2,
        changedFileCount: 2,
        deletedFileCount: 1,
        addedLineCount: 72,
        deletedLineCount: 9,
        lowerBoundFields: [],
      },
      mergeConditions: [],
    })
    expect(calls).toEqual([
      {
        binary: 'mcporter',
        args: [
          'call',
          'gitee.get_pull_detail',
          '--args',
          '{"owner":"acme","repo":"mobile","number":42}',
          '--output',
          'json',
        ],
      },
      {
        binary: 'mcporter',
        args: [
          'call',
          'gitee.compare_branches_tags',
          '--args',
          '{"owner":"acme","repo":"mobile","base":"base-sha","head":"head-sha"}',
          '--output',
          'json',
        ],
      },
    ])
  })

  it('maps Gitee conflicts without a reverse comparison request', async () => {
    let detailCalls = 0
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'mcporter',
      command: async (_binary, args) => {
        if (args[1] === 'gitee.get_pull_detail') {
          detailCalls += 1
          return jsonSuccess({
            title: 'Conflicting Gitee PR',
            state: 'open',
            user: { login: 'gitee-user' },
            draft: false,
            head: { label: 'feature', sha: 'head' },
            base: { label: 'main', sha: 'base' },
            updated_at: '2026-07-31T08:00:00+08:00',
            is_conflict: true,
          })
        }
        if (args[3]?.includes('"base":"base","head":"head"'))
          return jsonSuccess({
            commits: [{ sha: '1' }],
            files: [{ filename: 'changed.ts', status: 'modified', additions: 1, deletions: 1 }],
            truncated: false,
          })
        return jsonSuccess({ commits: [{ sha: '1' }], truncated: true })
      },
    })

    const resolved = registry.resolve(refFromUrl('https://gitee.com/acme/mobile/pulls/42'))
    const snapshot = await settleWithFakeTimers(() => resolved!.adapter.view(resolved!.ref))
    expect(snapshot).toMatchObject({
      mergeable: false,
      mergeState: 'conflict',
      mergeConditions: [
        {
          level: 'blocking',
          text: '源分支与目标分支存在冲突',
          action: 'resolve_conflict',
        },
      ],
    })
    expect(detailCalls).toBe(3)
  })

  it('re-reads a transient Gitee conflict flag until it settles', async () => {
    let detailCalls = 0
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'mcporter',
      command: async (_binary, args) => {
        if (args[1] === 'gitee.get_pull_detail') {
          detailCalls += 1
          return jsonSuccess({
            title: 'Settling Gitee PR',
            state: 'open',
            user: { login: 'gitee-user' },
            draft: false,
            head: { label: 'feature', sha: 'head' },
            base: { label: 'main', sha: 'base' },
            updated_at: '2026-07-31T08:00:00+08:00',
            is_conflict: detailCalls === 1,
          })
        }
        if (args[3]?.includes('"base":"base","head":"head"'))
          return jsonSuccess({
            commits: [{ sha: '1' }],
            files: [{ filename: 'changed.ts', status: 'modified', additions: 1, deletions: 1 }],
            truncated: false,
          })
        return jsonSuccess({ commits: [{ sha: '1' }], truncated: true })
      },
    })

    const resolved = registry.resolve(refFromUrl('https://gitee.com/acme/mobile/pulls/42'))
    const snapshot = await settleWithFakeTimers(() => resolved!.adapter.view(resolved!.ref))
    expect(snapshot).toMatchObject({ mergeable: true, mergeState: 'mergeable' })
    expect(detailCalls).toBe(2)
  })

  it('shows only the actionable draft condition for a Gitee draft', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'mcporter',
      command: async (_binary, args) => {
        if (args[1] === 'gitee.get_pull_detail') {
          return jsonSuccess({
            title: 'Draft Gitee PR',
            state: 'open',
            user: { login: 'gitee-user' },
            draft: true,
            head: { label: 'feature', sha: 'head' },
            base: { label: 'main', sha: 'base' },
            updated_at: '2026-07-31T08:00:00+08:00',
            is_conflict: false,
          })
        }
        return jsonSuccess({ commits: [], files: [], truncated: false })
      },
    })

    const resolved = registry.resolve(refFromUrl('https://gitee.com/acme/mobile/pulls/42'))
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeable: false,
      mergeState: 'blocked',
      mergeConditions: [{ level: 'blocking', text: '该变更仍是草稿', action: 'handle' }],
    })
  })

  it('keeps Gitee truncated statistics as visible lower bounds', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'mcporter',
      command: async (_binary, args) => {
        if (args[1] === 'gitee.get_pull_detail') {
          return jsonSuccess({
            title: 'Incomplete Gitee comparison',
            state: 'open',
            user: { login: 'gitee-user' },
            draft: false,
            head: { label: 'feature', sha: 'head' },
            base: { label: 'main', sha: 'base' },
            updated_at: '2026-07-31T08:00:00+08:00',
            is_conflict: false,
          })
        }
        if (args[3]?.includes('"base":"base","head":"head"'))
          return jsonSuccess({ commits: [{ sha: '1' }], files: [], truncated: true })
        return jsonSuccess({ commits: [], truncated: false })
      },
    })

    const resolved = registry.resolve(refFromUrl('https://gitee.com/acme/mobile/pulls/42'))
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      title: 'Incomplete Gitee comparison',
      changeSummary: {
        status: 'available',
        commitCount: 1,
        changedFileCount: 0,
        lowerBoundFields: [
          'commitCount',
          'changedFileCount',
          'deletedFileCount',
          'addedLineCount',
          'deletedLineCount',
        ],
      },
    })
  })

  it('keeps Gitee core status when its comparison API fails', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'mcporter',
      command: async (_binary, args) => {
        if (args[1] === 'gitee.get_pull_detail') {
          return jsonSuccess({
            title: 'Gitee core survives',
            state: 'open',
            user: { login: 'gitee-user' },
            draft: false,
            head: { label: 'feature', sha: 'head' },
            base: { label: 'main', sha: 'base' },
            updated_at: '2026-07-31T08:00:00+08:00',
            is_conflict: false,
          })
        }
        return { ...success, succeeded: false, diagnostic: 'comparison timed out' }
      },
    })

    const resolved = registry.resolve(refFromUrl('https://gitee.com/acme/mobile/pulls/42'))
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      title: 'Gitee core survives',
      mergeState: 'mergeable',
      changeSummary: {
        status: 'unavailable',
        reason: 'Gitee 变更统计失败：comparison timed out',
      },
    })
  })

  it('rejects a Gitee snapshot with missing required core fields', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'mcporter',
      command: async () =>
        jsonSuccess({
          title: 'Incomplete Gitee PR',
          state: 'open',
          draft: false,
          head: { label: 'feature', sha: 'head' },
          base: { label: 'main', sha: 'base' },
          is_conflict: false,
        }),
    })

    const resolved = registry.resolve(refFromUrl('https://gitee.com/acme/mobile/pulls/42'))
    await expect(resolved?.adapter.view(resolved.ref)).rejects.toMatchObject({
      message: '平台返回缺少或包含无效字段：Gitee updated_at（原始值：undefined）',
      reason: 'invalid_output',
    })
  })

  it('uses the fixed Gitee approve, tester bypass, and single merge sequence', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'mcporter',
      command: async (binary, args) => {
        calls.push({ binary, args })
        return jsonSuccess({
          content: [{ type: 'text', text: 'Operation completed successfully' }],
        })
      },
    })

    const resolved = registry.resolve(
      refFromUrl('https://gitee.com/acme/mobile/pulls/42?tab=files#top'),
    )
    await expect(resolved?.adapter.merge(resolved.ref)).resolves.toMatchObject({ succeeded: true })
    expect(calls).toEqual([
      {
        binary: 'mcporter',
        args: [
          'call',
          'gitee.manage_pull_review',
          '--args',
          '{"owner":"acme","repo":"mobile","number":42,"action":"approve","force":true}',
          '--output',
          'json',
        ],
      },
      {
        binary: 'mcporter',
        args: [
          'call',
          'gitee.update_pull',
          '--args',
          '{"owner":"acme","repo":"mobile","number":42,"testers_number":0}',
          '--output',
          'json',
        ],
      },
      {
        binary: 'mcporter',
        args: [
          'call',
          'gitee.merge_pull',
          '--args',
          '{"owner":"acme","repo":"mobile","number":42,"merge_method":"merge","prune_source_branch":true,"close_related_issue":false}',
          '--output',
          'json',
        ],
      },
    ])
  })

  it('still attempts the Gitee merge exactly once when preparation commands fail', async () => {
    const calls: string[] = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'mcporter',
      command: async (_binary, args) => {
        calls.push(args[1] ?? '')
        if (args[1] === 'gitee.manage_pull_review') throw new Error('review transport failed')
        if (args[1] === 'gitee.update_pull')
          return { ...success, succeeded: false, diagnostic: 'preparation rejected' }
        return jsonSuccess({
          content: [{ type: 'text', text: 'Operation completed successfully' }],
        })
      },
    })

    const resolved = registry.resolve(refFromUrl('https://gitee.com/acme/mobile/pulls/42'))
    await expect(resolved?.adapter.merge(resolved.ref)).resolves.toMatchObject({ succeeded: true })
    expect(calls).toEqual(['gitee.manage_pull_review', 'gitee.update_pull', 'gitee.merge_pull'])
    expect(calls.filter((tool) => tool === 'gitee.merge_pull')).toHaveLength(1)
  })

  it('resolves merge-path status with a single lightweight call on each platform', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: (tool) => tool,
      command: async (binary, args) => {
        calls.push({ binary, args })
        if (binary === 'gh') return jsonSuccess({ state: 'OPEN', baseRefName: 'main' })
        if (binary === 'glab') return jsonSuccess({ state: 'opened', target_branch: 'main' })
        return jsonSuccess({ state: 'open', base: { label: 'main', sha: 'base-sha' } })
      },
    })

    const github = registry.resolve(refFromUrl('https://github.com/acme/mobile/pull/42'))
    await expect(github?.adapter.status(github.ref)).resolves.toEqual({
      state: 'open',
      base: { label: 'main' },
    })
    const gitlab = registry.resolve(
      refFromUrl('https://gitlab.com/acme/mobile/-/merge_requests/42'),
    )
    await expect(gitlab?.adapter.status(gitlab.ref)).resolves.toEqual({
      state: 'open',
      base: { label: 'main' },
    })
    const gitee = registry.resolve(refFromUrl('https://gitee.com/acme/mobile/pulls/42'))
    await expect(gitee?.adapter.status(gitee.ref)).resolves.toEqual({
      state: 'open',
      base: { label: 'main' },
    })

    expect(calls).toEqual([
      {
        binary: 'gh',
        args: [
          'pr',
          'view',
          'https://github.com/acme/mobile/pull/42',
          '--json',
          'state,baseRefName',
        ],
      },
      { binary: 'glab', args: ['mr', 'view', '42', '--repo', 'acme/mobile', '--output', 'json'] },
      {
        binary: 'mcporter',
        args: [
          'call',
          'gitee.get_pull_detail',
          '--args',
          JSON.stringify({ owner: 'acme', repo: 'mobile', number: 42 }),
          '--output',
          'json',
        ],
      },
    ])
  })

  it('detects a Gitee MCP error envelope even when mcporter exits zero', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => 'mcporter',
      command: async () =>
        jsonSuccess({
          server: 'gitee',
          tool: 'merge_pull',
          error: '401 Unauthorized',
          issue: { kind: 'http', statusCode: 401, rawMessage: 'token expired' },
        }),
    })

    const resolved = registry.resolve(refFromUrl('https://gitee.com/acme/mobile/pulls/42'))
    await expect(resolved?.adapter.merge(resolved.ref)).resolves.toMatchObject({
      succeeded: false,
      exit_code: 0,
      diagnostic: '401 Unauthorized',
      failure_reason: 'unauthenticated',
    })
  })
})

describe('pull request close and update', () => {
  it('routes GitHub close and update through gh with only the requested fields', async () => {
    const calls: string[][] = []
    const registry = createPullRequestAdapterRegistry({
      command: async (_binary, args) => {
        calls.push(args)
        return success
      },
    })
    const ref = refFromUrl('https://github.com/acme/mobile/pull/42')
    const resolved = registry.resolve(ref)
    await resolved?.adapter.close(ref)
    await resolved?.adapter.update(ref, { title: 'T' })
    await resolved?.adapter.update(ref, { body: 'B' })
    expect(calls).toEqual([
      ['pr', 'close', 'https://github.com/acme/mobile/pull/42'],
      ['pr', 'edit', 'https://github.com/acme/mobile/pull/42', '--title', 'T'],
      ['pr', 'edit', 'https://github.com/acme/mobile/pull/42', '--body', 'B'],
    ])
  })

  it('routes GitLab close and update with the host environment', async () => {
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = []
    const registry = createPullRequestAdapterRegistry({
      command: async (_binary, args, options) => {
        calls.push({ args, ...(options?.env === undefined ? {} : { env: options.env }) })
        return success
      },
    })
    const ref = refFromUrl('https://gitlab.example.test/acme/app/-/merge_requests/42')
    const resolved = registry.resolve(ref)
    await resolved?.adapter.close(ref)
    await resolved?.adapter.update(ref, { title: 'T', body: 'B' })
    expect(calls).toEqual([
      {
        args: ['mr', 'close', '42', '--repo', 'acme/app'],
        env: { GITLAB_HOST: 'gitlab.example.test', NO_COLOR: '1' },
      },
      {
        args: [
          'mr',
          'update',
          '42',
          '--repo',
          'acme/app',
          '--yes',
          '--title',
          'T',
          '--description',
          'B',
        ],
        env: { GITLAB_HOST: 'gitlab.example.test', NO_COLOR: '1' },
      },
    ])
  })

  it('routes Gitee close through update_pull and rejects an MCP error envelope', async () => {
    const calls: Array<{ args: string[] }> = []
    let response: PullRequestCommandResult = jsonSuccess({ title: 'Gitee' })
    const registry = createPullRequestAdapterRegistry({
      command: async (_binary, args) => {
        calls.push({ args })
        return response
      },
    })
    const ref = refFromUrl('https://gitee.com/acme/mobile/pulls/42')
    const resolved = registry.resolve(ref)
    await expect(resolved?.adapter.close(ref)).resolves.toMatchObject({ succeeded: true })
    expect(calls[0]?.args).toEqual([
      'call',
      'gitee.update_pull',
      '--args',
      '{"owner":"acme","repo":"mobile","number":42,"state":"closed"}',
      '--output',
      'json',
    ])
    response = jsonSuccess({ error: 'no permission' })
    await expect(resolved?.adapter.close(ref)).resolves.toMatchObject({
      succeeded: false,
      diagnostic: 'no permission',
    })
  })

  it('verifies a Gitee description update and refuses to write when it cannot read back', async () => {
    const calls: Array<{ args: string[] }> = []
    let body: PullRequestBodyReadResult = { status: 'available', text: 'Old body' }
    const registry = createPullRequestAdapterRegistry({
      command: async (_binary, args) => {
        calls.push({ args })
        return jsonSuccess({ title: 'Gitee' })
      },
      giteeBody: async () => body,
    })
    const ref = refFromUrl('https://gitee.com/acme/mobile/pulls/42')
    const resolved = registry.resolve(ref)
    await expect(resolved?.adapter.update(ref, { body: 'New body' })).resolves.toMatchObject({
      succeeded: true,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.args).toContain('gitee.update_pull')
    body = {
      status: 'unavailable',
      reason: 'unauthenticated',
      detail: '没有可用的 Gitee token',
    }
    await expect(resolved?.adapter.update(ref, { body: 'New body' })).rejects.toMatchObject({
      reason: 'unauthenticated',
      message: '没有可用的 Gitee token',
    })
    expect(calls).toHaveLength(1)
    await expect(resolved?.adapter.update(ref, { title: 'T' })).resolves.toMatchObject({
      succeeded: true,
    })
    expect(calls).toHaveLength(2)
  })
})

describe('pull request command execution', () => {
  it('executes an absolute binary without a shell and normalizes bounded output', async () => {
    const result = await runPullRequestCommand(process.execPath, [
      '-e',
      "process.stdout.write('\\u001b[31m' + 'x'.repeat(5000) + '\\u001b[0m')",
    ])

    expect(result).toMatchObject({ succeeded: true, exit_code: 0, stderr: '', diagnostic: null })
    expect(result.stdout).not.toContain('\u001b[')
    expect(result.stdout.length).toBeLessThanOrEqual(2000)
  })

  it('returns a readable normalized diagnostic for a non-zero exit', async () => {
    const result = await runPullRequestCommand(process.execPath, [
      '-e',
      "process.stderr.write('\\u001b[31mmerge denied\\u001b[0m'); process.exit(7)",
    ])

    expect(result).toEqual({
      succeeded: false,
      exit_code: 7,
      stdout: '',
      stderr: 'merge denied',
      diagnostic: 'merge denied',
      failure_reason: 'rejected',
    })
  })

  it('classifies an authentication failure for user-facing guidance', async () => {
    const result = await runPullRequestCommand(process.execPath, [
      '-e',
      "process.stderr.write('authentication required: run auth login'); process.exit(1)",
    ])

    expect(result).toMatchObject({
      succeeded: false,
      failure_reason: 'unauthenticated',
      diagnostic: 'authentication required: run auth login',
    })
  })

  it('keeps bounded display output while preserving complete JSON for adapter parsing', async () => {
    const largeJson = JSON.stringify({ title: 'x'.repeat(4_000), state: 'OPEN' })
    const result = await runPullRequestCommand(process.execPath, [
      '-e',
      `process.stdout.write(${JSON.stringify(largeJson)})`,
    ])

    expect(result.stdout.length).toBe(2_000)
    expect(result.raw_stdout).toBe(largeJson)
    expect(JSON.parse(result.raw_stdout ?? '')).toMatchObject({ state: 'OPEN' })
  })
})

function jsonSuccess(value: unknown): PullRequestCommandResult {
  const json = JSON.stringify(value)
  return { ...success, raw_stdout: json, stdout: json }
}

describe('pull request failure classification', () => {
  it.each([
    [
      'GitHub GraphQL missing repository',
      "GraphQL: Could not resolve to a Repository with the name 'acme/missing'. (repository)",
    ],
    [
      'GitHub GraphQL missing change',
      'GraphQL: Could not resolve to a PullRequest with the number of 42.',
    ],
    [
      'GitLab 404',
      'GET https://gitlab.com/api/v4/projects/1/merge_requests/42: 404 {message: 404 Not Found}',
    ],
    ['Gitea body message', 'not found'],
  ])('maps %s to not_found', (_label, diagnostic) => {
    expect(classifyFailure(diagnostic, false)).toBe('not_found')
  })

  it.each([
    ['connection refused', 'connect: connection refused', 'unavailable'],
    ['DNS lookup failure', 'dial tcp: lookup gitlab.com: no such host', 'rejected'],
    ['authentication failure', 'HTTP 401: Unauthorized', 'unauthenticated'],
    ['gateway failure', 'HTTP 502: Bad Gateway', 'unavailable'],
    ['empty diagnostic', '', 'unknown'],
  ])('keeps a real %s out of not_found', (_label, diagnostic, expected) => {
    expect(classifyFailure(diagnostic, false)).toBe(expected)
  })

  it('trusts the platform HTTP status over the diagnostic text', () => {
    expect(classifyFailure('boom', false, 404)).toBe('not_found')
    expect(classifyFailure('not found', false, 401)).toBe('unauthenticated')
    expect(classifyFailure('not found', false, 500)).toBe('unavailable')
    expect(classifyFailure('not found', false, 422)).toBe('rejected')
  })
})
