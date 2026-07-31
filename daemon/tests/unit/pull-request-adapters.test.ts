import { describe, expect, it } from 'vitest'
import {
  createPullRequestAdapterRegistry,
  type PullRequestCommandResult,
  runPullRequestCommand,
} from '../../src/services/pull-request-adapters.js'

const success: PullRequestCommandResult = {
  succeeded: true,
  exit_code: 0,
  stdout: '',
  stderr: '',
  diagnostic: null,
}

describe('pull request adapter registry', () => {
  it('keeps GitHub view argv and JSON mapping inside the selected adapter', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/usr/bin/gh',
      command: async (binary, args) => {
        calls.push({ binary, args })
        if (args[1] === 'view') {
          return {
            ...success,
            stdout: JSON.stringify({
              title: 'Adapter view',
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
        return { ...success, stdout: JSON.stringify({ behind_by: 2 }) }
      },
    })

    const resolved = registry.resolve('https://github.com/acme/mobile/pull/42')
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      title: 'Adapter view',
      state: 'open',
      author: 'octocat',
      mergeable: true,
      merge_state: 'mergeable',
      merge_conditions: [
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
    expect(calls[0]).toMatchObject({
      binary: '/usr/bin/gh',
      args: ['pr', 'view', 'https://github.com/acme/mobile/pull/42', '--json', expect.any(String)],
    })
  })

  it('rejects a successful GitHub command that omits required snapshot fields', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/usr/bin/gh',
      command: async (_binary, args) =>
        args[1] === 'view'
          ? { ...success, stdout: JSON.stringify({ state: 'OPEN' }) }
          : { ...success, stdout: JSON.stringify({ behind_by: 0 }) },
    })

    const resolved = registry.resolve('https://github.com/acme/mobile/pull/42')
    await expect(resolved?.adapter.view(resolved.ref)).rejects.toMatchObject({
      reason: 'invalid_output',
    })
  })

  it('preserves an unrecognized GitHub merge state in the invalid output diagnostic', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/usr/bin/gh',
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

    const resolved = registry.resolve('https://github.com/acme/mobile/pull/42')
    await expect(resolved?.adapter.view(resolved.ref)).rejects.toMatchObject({
      reason: 'invalid_output',
      message: expect.stringContaining('FUTURE_STATUS'),
    })
  })

  it('keeps GitHub BEHIND actionable when the optional compare request fails', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/usr/bin/gh',
      command: async (_binary, args) => {
        if (args[1] !== 'view') {
          return { ...success, succeeded: false, diagnostic: 'compare unavailable' }
        }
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
      },
    })

    const resolved = registry.resolve('https://github.com/acme/mobile/pull/42')
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeable: false,
      merge_state: 'blocked',
      merge_conditions: expect.arrayContaining([
        { level: 'blocking', text: '源分支需要更新', action: 'update' },
      ]),
    })
  })

  it('prioritizes an explicit GitHub conflict over a transient unknown flag', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/usr/bin/gh',
      command: async (_binary, args) =>
        args[1] === 'view'
          ? {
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
          : { ...success, stdout: JSON.stringify({ behind_by: 0 }) },
    })

    const resolved = registry.resolve('https://github.com/acme/mobile/pull/42')
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeable: false,
      merge_state: 'conflict',
    })
  })

  it('re-resolves the explicit URL and executes the GitHub canonical URL with fixed merge argv', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: (tool) => (tool === 'gh' ? '/usr/bin/gh' : null),
      command: async (binary, args) => {
        calls.push({ binary, args })
        return success
      },
    })

    const resolved = registry.resolve('https://github.com/acme/mobile/pull/42?tab=checks#top')
    expect(resolved?.ref.canonical_url).toBe('https://github.com/acme/mobile/pull/42')

    await expect(resolved?.adapter.merge(resolved.ref)).resolves.toEqual(success)
    expect(calls).toEqual([
      {
        binary: '/usr/bin/gh',
        args: ['pr', 'merge', 'https://github.com/acme/mobile/pull/42', '--merge'],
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
      resolveBinary: (tool) => (tool === 'glab' ? '/usr/bin/glab' : null),
      command: async (binary, args, options) => {
        calls.push({ binary, args, options })
        return success
      },
    })

    const resolved = registry.resolve(
      'https://gitlab.example.test/group/sub/project/-/merge_requests/17?view=parallel',
    )
    await resolved?.adapter.merge(resolved.ref)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      binary: '/usr/bin/glab',
      args: ['mr', 'merge', '17', '--repo', 'group/sub/project', '--yes', '--auto-merge=false'],
      options: {
        env: expect.objectContaining({ GITLAB_HOST: 'gitlab.example.test', NO_COLOR: '1' }),
      },
    })
  })

  it('normalizes a long-lived GitLab approval block into one actionable condition', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/usr/bin/glab',
      command: async () => ({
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
        }),
      }),
    })

    const resolved = registry.resolve('https://gitlab.example.test/acme/app/-/merge_requests/42')
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeable: false,
      merge_state: 'blocked',
      merge_conditions: [{ level: 'blocking', text: '尚未获得必要审批', action: 'handle' }],
    })
  })

  it('preserves an unrecognized GitLab merge state in the warning condition', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/usr/bin/glab',
      command: async () => ({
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
        }),
      }),
    })

    const resolved = registry.resolve('https://gitlab.example.test/acme/app/-/merge_requests/42')
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeable: false,
      merge_state: 'unknown',
      merge_conditions: [
        {
          level: 'warning',
          text: '平台返回未识别的合并状态：future_platform_state',
        },
      ],
    })
  })

  it('returns a condition-free terminal snapshot regardless of stale merge fields', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/usr/bin/gh',
      command: async (_binary, args) =>
        args[1] === 'view'
          ? {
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
          : { ...success, stdout: JSON.stringify({ behind_by: 9 }) },
    })

    const resolved = registry.resolve('https://github.com/acme/app/pull/42')
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      state: 'merged',
      mergeable: false,
      merge_state: 'terminal',
      merge_conditions: [],
    })
  })

  it('maps Gitee detail and reverse comparison into a platform-neutral snapshot', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: (tool) => (tool === 'mcporter' ? '/opt/bin/mcporter' : null),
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
        return jsonSuccess({ commits: [{ sha: '1' }, { sha: '2' }], truncated: false })
      },
    })

    const resolved = registry.resolve('https://gitee.com/acme/mobile/pulls/42')
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toEqual({
      title: 'Gitee adapter',
      state: 'open',
      author: 'gitee-user',
      is_draft: false,
      head: { label: 'feature/gitee', sha: 'head-sha' },
      base: { label: 'main' },
      updated_at: Date.parse('2026-07-31T08:00:00+08:00'),
      mergeable: true,
      merge_state: 'mergeable',
      merge_conditions: [
        {
          level: 'warning',
          text: '源分支落后 main 2 个提交',
          action: 'update',
        },
        { level: 'warning', text: '平台未提供审批和 CI 信息' },
      ],
    })
    expect(calls).toEqual([
      {
        binary: '/opt/bin/mcporter',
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
        binary: '/opt/bin/mcporter',
        args: [
          'call',
          'gitee.compare_branches_tags',
          '--args',
          '{"owner":"acme","repo":"mobile","base":"head-sha","head":"base-sha"}',
          '--output',
          'json',
        ],
      },
    ])
  })

  it('maps Gitee conflicts and treats truncated comparison as unknown behind', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/opt/bin/mcporter',
      command: async (_binary, args) =>
        args[1] === 'gitee.get_pull_detail'
          ? jsonSuccess({
              title: 'Conflicting Gitee PR',
              state: 'open',
              user: { login: 'gitee-user' },
              draft: false,
              head: { label: 'feature', sha: 'head' },
              base: { label: 'main', sha: 'base' },
              updated_at: '2026-07-31T08:00:00+08:00',
              is_conflict: true,
            })
          : jsonSuccess({ commits: [{ sha: '1' }], truncated: true }),
    })

    const resolved = registry.resolve('https://gitee.com/acme/mobile/pulls/42')
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      mergeable: false,
      merge_state: 'conflict',
      merge_conditions: [
        {
          level: 'blocking',
          text: '源分支与目标分支存在冲突',
          action: 'resolve_conflict',
        },
        { level: 'warning', text: '平台未提供审批和 CI 信息' },
      ],
    })
  })

  it('rejects a Gitee snapshot with missing required core fields', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/opt/bin/mcporter',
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

    const resolved = registry.resolve('https://gitee.com/acme/mobile/pulls/42')
    await expect(resolved?.adapter.view(resolved.ref)).rejects.toMatchObject({
      reason: 'invalid_output',
    })
  })

  it('uses fixed Gitee merge arguments derived only from the canonical ref', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/opt/bin/mcporter',
      command: async (binary, args) => {
        calls.push({ binary, args })
        return jsonSuccess({
          content: [{ type: 'text', text: 'Operation completed successfully' }],
        })
      },
    })

    const resolved = registry.resolve('https://gitee.com/acme/mobile/pulls/42?tab=files#top')
    await expect(resolved?.adapter.merge(resolved.ref)).resolves.toMatchObject({ succeeded: true })
    expect(calls).toEqual([
      {
        binary: '/opt/bin/mcporter',
        args: [
          'call',
          'gitee.merge_pull',
          '--args',
          '{"owner":"acme","repo":"mobile","number":42,"merge_method":"merge","prune_source_branch":false,"close_related_issue":false}',
          '--output',
          'json',
        ],
      },
    ])
  })

  it('detects a Gitee MCP error envelope even when mcporter exits zero', async () => {
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/opt/bin/mcporter',
      command: async () =>
        jsonSuccess({
          server: 'gitee',
          tool: 'merge_pull',
          error: '401 Unauthorized',
          issue: { kind: 'http', statusCode: 401, rawMessage: 'token expired' },
        }),
    })

    const resolved = registry.resolve('https://gitee.com/acme/mobile/pulls/42')
    await expect(resolved?.adapter.merge(resolved.ref)).resolves.toMatchObject({
      succeeded: false,
      exit_code: 0,
      diagnostic: '401 Unauthorized',
      failure_reason: 'unauthenticated',
    })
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
