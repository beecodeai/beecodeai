import { describe, expect, it } from 'vitest'
import { PullRequestViewService } from '../../src/services/pull-request-view.js'

describe('pull request view service', () => {
  it('maps a GitHub CLI snapshot and its base divergence to the mobile decision model', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const service = new PullRequestViewService(
      async (binary, args) => {
        calls.push({ binary, args })
        if (args[1] === 'view') {
          return JSON.stringify({
            title: 'Add PR cards',
            state: 'OPEN',
            author: { login: 'code1' },
            isDraft: false,
            headRefName: 'feature/pr-cards',
            headRefOid: 'deadbeef',
            baseRefName: 'main',
            updatedAt: '2026-07-30T01:00:00Z',
            reviewDecision: 'APPROVED',
            mergeable: 'MERGEABLE',
            mergeStateStatus: 'CLEAN',
            statusCheckRollup: [
              {
                name: 'unit',
                status: 'COMPLETED',
                conclusion: 'SUCCESS',
                detailsUrl: 'https://ci/unit',
              },
              { name: 'e2e', status: 'IN_PROGRESS', conclusion: null, detailsUrl: null },
            ],
          })
        }
        return JSON.stringify({ behind_by: 7 })
      },
      () => 'gh-real',
    )

    await expect(service.view('https://github.com/acme/app/pull/12?tab=checks')).resolves.toEqual({
      title: 'Add PR cards',
      state: 'open',
      author: 'code1',
      is_draft: false,
      head: { label: 'feature/pr-cards', sha: 'deadbeef' },
      base: { label: 'main' },
      updated_at: Date.parse('2026-07-30T01:00:00Z'),
      mergeable: true,
      merge_state: 'mergeable',
      merge_conditions: [
        {
          level: 'warning',
          text: '源分支落后 main 7 个提交',
          action: 'update',
        },
        { level: 'pending', text: 'CI 有 1 项运行中' },
        { level: 'success', text: '审查已通过' },
      ],
    })
    expect(calls).toEqual([
      {
        binary: 'gh-real',
        args: expect.arrayContaining(['pr', 'view', 'https://github.com/acme/app/pull/12']),
      },
      {
        binary: 'gh-real',
        args: ['api', 'repos/acme/app/compare/main...feature/pr-cards'],
      },
    ])
  })

  it('maps GitLab conflict and diverged commits without leaking platform status values', async () => {
    const service = new PullRequestViewService(
      async (_binary, args) => {
        expect(args).toEqual([
          'mr',
          'view',
          '42',
          '--repo',
          'group/sub/project',
          '--output',
          'json',
        ])
        return JSON.stringify({
          title: 'Fix migration',
          state: 'opened',
          author: { username: 'code1' },
          draft: true,
          source_branch: 'fix/migration',
          sha: 'cafebabe',
          target_branch: 'main',
          updated_at: '2026-07-30T01:00:00Z',
          detailed_merge_status: 'conflict',
          has_conflicts: true,
          diverged_commits_count: 3,
          pipeline: { status: 'failed', web_url: 'https://ci/pipeline' },
        })
      },
      () => 'glab-real',
    )

    await expect(
      service.view('https://gitlab.example.test/group/sub/project/-/merge_requests/42'),
    ).resolves.toMatchObject({
      state: 'open',
      author: 'code1',
      is_draft: true,
      head: { label: 'fix/migration', sha: 'cafebabe' },
      base: { label: 'main' },
      mergeable: false,
      merge_state: 'conflict',
      merge_conditions: [
        {
          level: 'blocking',
          text: '源分支与目标分支存在冲突',
          action: 'resolve_conflict',
        },
        { level: 'blocking', text: '该 MR 仍是草稿', action: 'handle' },
        {
          level: 'blocking',
          text: 'Pipeline 失败',
          url: 'https://ci/pipeline',
          action: 'fix_ci',
        },
        {
          level: 'blocking',
          text: '源分支落后 main 3 个提交',
          action: 'update',
        },
      ],
    })
  })

  it('keeps GitLab mergeability unknown while the platform is still checking', async () => {
    const service = new PullRequestViewService(
      async () =>
        JSON.stringify({
          title: 'Checking mergeability',
          state: 'opened',
          author: { username: 'code1' },
          draft: false,
          source_branch: 'feature',
          sha: 'cafebabe',
          target_branch: 'main',
          updated_at: '2026-07-30T01:00:00Z',
          detailed_merge_status: 'checking',
          has_conflicts: false,
          diverged_commits_count: 0,
        }),
      () => 'glab-real',
    )

    await expect(
      service.view('https://gitlab.example.test/group/project/-/merge_requests/42'),
    ).resolves.toMatchObject({
      merge_state: 'checking',
      mergeable: false,
      merge_conditions: [{ level: 'pending', text: '平台正在检查是否可合并' }],
    })
  })
})
