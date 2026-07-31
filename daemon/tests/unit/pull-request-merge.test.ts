import { describe, expect, it, vi } from 'vitest'
import {
  PullRequestAdapterRegistry,
  type PullRequestPlatformAdapter,
  type PullRequestSnapshot,
} from '../../src/services/pull-request-adapters.js'
import {
  PullRequestMergeService,
  PullRequestPostViewError,
} from '../../src/services/pull-request-merge.js'

const mergedSnapshot: PullRequestSnapshot = {
  title: 'Merge me',
  state: 'merged',
  author: 'code1',
  is_draft: false,
  head: { label: 'feature', sha: 'abc123' },
  base: { label: 'main' },
  updated_at: 1,
  checks: [],
  review_decision: 'approved',
  mergeable: false,
  merge_state: 'blocked',
  behind: 0,
}

describe('pull request merge service', () => {
  it('reports merged only from the refreshed snapshot and writes one system audit', async () => {
    const writeAudit = vi.fn().mockResolvedValue(undefined)
    const adapter: PullRequestPlatformAdapter = {
      platform: 'github',
      merge: vi.fn().mockResolvedValue({
        succeeded: true,
        exit_code: 0,
        stdout: 'merged',
        stderr: '',
        diagnostic: null,
      }),
      view: vi.fn().mockResolvedValue(mergedSnapshot),
    }
    const service = new PullRequestMergeService({
      registry: new PullRequestAdapterRegistry([adapter]),
      writeAudit,
      now: () => Date.parse('2026-07-31T01:00:00Z'),
    })

    await expect(
      service.merge('repo_1', 'https://github.com/acme/mobile/pull/42?tab=checks'),
    ).resolves.toEqual({
      outcome: 'merged',
      cli_succeeded: true,
      snapshot: mergedSnapshot,
      diagnostic: null,
    })
    expect(writeAudit).toHaveBeenCalledTimes(1)
    expect(writeAudit).toHaveBeenCalledWith(
      'repo_1',
      expect.stringContaining('https://github.com/acme/mobile/pull/42'),
    )
    expect(writeAudit.mock.calls[0][1]).toContain('刷新状态：merged')
  })

  it('returns not_merged when CLI fails but the refreshed snapshot is available', async () => {
    const writeAudit = vi.fn().mockResolvedValue(undefined)
    const openSnapshot = { ...mergedSnapshot, state: 'open' as const, mergeable: true }
    const adapter: PullRequestPlatformAdapter = {
      platform: 'github',
      merge: vi.fn().mockResolvedValue({
        succeeded: false,
        exit_code: 1,
        stdout: '',
        stderr: 'branch protection blocked the merge',
        diagnostic: 'branch protection blocked the merge',
      }),
      view: vi.fn().mockResolvedValue(openSnapshot),
    }
    const service = new PullRequestMergeService({
      registry: new PullRequestAdapterRegistry([adapter]),
      writeAudit,
    })

    await expect(
      service.merge('repo_1', 'https://github.com/acme/mobile/pull/42'),
    ).resolves.toEqual({
      outcome: 'not_merged',
      cli_succeeded: false,
      snapshot: openSnapshot,
      diagnostic: 'branch protection blocked the merge',
    })
    expect(writeAudit).toHaveBeenCalledTimes(1)
    expect(writeAudit.mock.calls[0][1]).toContain('CLI 结果：失败（exit 1）')
    expect(writeAudit.mock.calls[0][1]).toContain('刷新状态：open')
  })

  it('does not attribute an already-merged refreshed state to a failed CLI attempt', async () => {
    const adapter: PullRequestPlatformAdapter = {
      platform: 'github',
      merge: vi.fn().mockResolvedValue({
        succeeded: false,
        exit_code: 1,
        stdout: '',
        stderr: 'merge command failed',
        diagnostic: 'merge command failed',
      }),
      view: vi.fn().mockResolvedValue(mergedSnapshot),
    }
    const service = new PullRequestMergeService({
      registry: new PullRequestAdapterRegistry([adapter]),
      writeAudit: vi.fn().mockResolvedValue(undefined),
    })

    await expect(
      service.merge('repo_1', 'https://github.com/acme/mobile/pull/42'),
    ).resolves.toMatchObject({ outcome: 'not_merged', cli_succeeded: false })
  })

  it('audits a successful CLI execution before surfacing a post-view failure', async () => {
    const writeAudit = vi.fn().mockResolvedValue(undefined)
    const adapter: PullRequestPlatformAdapter = {
      platform: 'github',
      merge: vi.fn().mockResolvedValue({ ...successExecution(), succeeded: true }),
      view: vi.fn().mockRejectedValue(new Error('platform unavailable')),
    }
    const service = new PullRequestMergeService({
      registry: new PullRequestAdapterRegistry([adapter]),
      writeAudit,
    })

    const error = await service
      .merge('repo_1', 'https://github.com/acme/mobile/pull/42')
      .catch((caught) => caught)

    expect(error).toBeInstanceOf(PullRequestPostViewError)
    expect(error).toMatchObject({
      cli_succeeded: true,
      diagnostic: 'platform unavailable',
    })
    expect(writeAudit).toHaveBeenCalledTimes(1)
    expect(writeAudit.mock.calls[0][1]).toContain('刷新状态：失败')
  })

  it('audits both failures and preserves cli_succeeded=false when merge and post-view fail', async () => {
    const writeAudit = vi.fn().mockResolvedValue(undefined)
    const adapter: PullRequestPlatformAdapter = {
      platform: 'github',
      merge: vi.fn().mockResolvedValue({
        succeeded: false,
        exit_code: 1,
        stdout: '',
        stderr: 'merge rejected',
        diagnostic: 'merge rejected',
      }),
      view: vi.fn().mockRejectedValue(new Error('refresh unavailable')),
    }
    const service = new PullRequestMergeService({
      registry: new PullRequestAdapterRegistry([adapter]),
      writeAudit,
    })

    const error = await service
      .merge('repo_1', 'https://github.com/acme/mobile/pull/42')
      .catch((caught) => caught)

    expect(error).toMatchObject({ cli_succeeded: false, diagnostic: 'refresh unavailable' })
    expect(writeAudit).toHaveBeenCalledTimes(1)
    expect(writeAudit.mock.calls[0][1]).toContain('CLI 结果：失败（exit 1）')
    expect(writeAudit.mock.calls[0][1]).toContain('诊断：merge rejected')
  })
})

function successExecution() {
  return {
    succeeded: true,
    exit_code: 0,
    stdout: '',
    stderr: '',
    diagnostic: null,
  }
}
