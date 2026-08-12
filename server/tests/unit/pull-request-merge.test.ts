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
  mergeable: false,
  merge_state: 'terminal',
  merge_conditions: [],
}

describe('pull request merge service', () => {
  it('authorizes from a pre-merge snapshot before invoking the platform merge command', async () => {
    const calls: string[] = []
    const adapter: PullRequestPlatformAdapter = {
      platform: 'github',
      view: vi.fn().mockImplementation(async () => {
        calls.push('view')
        return mergedSnapshot
      }),
      merge: vi.fn().mockImplementation(async () => {
        calls.push('merge')
        return {
          succeeded: true,
          exit_code: 0,
          stdout: 'merged',
          stderr: '',
          diagnostic: null,
        }
      }),
    }
    const service = new PullRequestMergeService({
      registry: new PullRequestAdapterRegistry([adapter]),
      writeAudit: vi.fn(),
    })
    const authorize = vi.fn().mockImplementation(async () => calls.push('authorize'))

    await service.merge('repo_1', 'https://github.com/acme/mobile/pull/42', authorize)

    expect(authorize).toHaveBeenCalledWith(mergedSnapshot)
    expect(calls).toEqual(['view', 'authorize', 'merge', 'view'])
  })

  it('does not invoke the platform merge command when pre-merge authorization fails', async () => {
    const adapter: PullRequestPlatformAdapter = {
      platform: 'github',
      view: vi.fn().mockResolvedValue(mergedSnapshot),
      merge: vi.fn(),
    }
    const service = new PullRequestMergeService({
      registry: new PullRequestAdapterRegistry([adapter]),
      writeAudit: vi.fn(),
    })
    const denied = new Error('not authorized')

    await expect(
      service.merge('repo_1', 'https://github.com/acme/mobile/pull/42', async () => {
        throw denied
      }),
    ).rejects.toBe(denied)
    expect(adapter.merge).not.toHaveBeenCalled()
  })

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
      cli_failure_reason: null,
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

  it('returns not_merged and writes no system comment when refreshed state is open', async () => {
    const writeAudit = vi.fn().mockResolvedValue(undefined)
    const openSnapshot = {
      ...mergedSnapshot,
      state: 'open' as const,
      mergeable: true,
      merge_state: 'mergeable' as const,
    }
    const adapter: PullRequestPlatformAdapter = {
      platform: 'github',
      merge: vi.fn().mockResolvedValue({
        succeeded: false,
        exit_code: 1,
        stdout: '',
        stderr: 'branch protection blocked the merge',
        diagnostic: 'branch protection blocked the merge',
        failure_reason: 'rejected',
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
      cli_failure_reason: 'rejected',
      snapshot: openSnapshot,
      diagnostic: 'branch protection blocked the merge',
    })
    expect(writeAudit).not.toHaveBeenCalled()
  })

  it('reports platform-confirmed merged while preserving a failed CLI result', async () => {
    const writeAudit = vi.fn().mockResolvedValue(undefined)
    const adapter: PullRequestPlatformAdapter = {
      platform: 'github',
      merge: vi.fn().mockResolvedValue({
        succeeded: false,
        exit_code: 1,
        stdout: '',
        stderr: 'merge command failed',
        diagnostic: 'merge command failed',
        failure_reason: 'rejected',
      }),
      view: vi.fn().mockResolvedValue(mergedSnapshot),
    }
    const service = new PullRequestMergeService({
      registry: new PullRequestAdapterRegistry([adapter]),
      writeAudit,
    })

    await expect(
      service.merge('repo_1', 'https://github.com/acme/mobile/pull/42'),
    ).resolves.toEqual({
      outcome: 'merged',
      cli_succeeded: false,
      cli_failure_reason: 'rejected',
      snapshot: mergedSnapshot,
      diagnostic: 'merge command failed',
    })
    expect(writeAudit).toHaveBeenCalledTimes(1)
    expect(writeAudit.mock.calls[0][1]).toContain('CLI 结果：失败（exit 1）')
    expect(writeAudit.mock.calls[0][1]).toContain('刷新状态：merged')
  })

  it('writes no system comment before surfacing a post-view failure', async () => {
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
      cli_diagnostic: null,
    })
    expect(writeAudit).not.toHaveBeenCalled()
  })

  it('writes no system comment and preserves both diagnostics when merge and post-view fail', async () => {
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

    expect(error).toMatchObject({
      cli_succeeded: false,
      diagnostic: 'refresh unavailable',
      cli_diagnostic: 'merge rejected',
    })
    expect(writeAudit).not.toHaveBeenCalled()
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
