import { beforeEach, describe, expect, it, vi } from 'vitest'

const view = vi.hoisted(() => vi.fn())
const merge = vi.hoisted(() => vi.fn())

vi.mock('../../src/services/pull-request-view.js', () => ({
  PullRequestViewService: class {
    view = view
  },
  UnsupportedPullRequestUrlError: class UnsupportedPullRequestUrlError extends Error {},
  PullRequestCliUnavailableError: class PullRequestCliUnavailableError extends Error {},
}))

vi.mock('../../src/services/pull-request-merge.js', () => ({
  PullRequestMergeService: class {
    merge = merge
  },
  UnsupportedPullRequestMergeUrlError: class UnsupportedPullRequestMergeUrlError extends Error {},
  PullRequestPostViewError: class PullRequestPostViewError extends Error {
    cli_succeeded: boolean
    diagnostic: string
    cli_diagnostic: string | null
    cli_failure_reason: string | null
    constructor(
      cliSucceeded: boolean,
      diagnostic: string,
      cliDiagnostic: string | null,
      cliFailureReason: string | null,
    ) {
      super(diagnostic)
      this.cli_succeeded = cliSucceeded
      this.diagnostic = diagnostic
      this.cli_diagnostic = cliDiagnostic
      this.cli_failure_reason = cliFailureReason
    }
  },
}))

vi.mock('../../src/db/tasks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/tasks.js')>()
  return { ...actual, getTask: vi.fn() }
})

import { getTask } from '../../src/db/tasks.js'
import { handlePullRequestMerge, handlePullRequestView } from '../../src/handlers/pull-request.js'
import { Methods } from '../../src/protocol.js'
import type { HandlerCtx } from '../../src/rpc.js'
import type { SessionRegistry } from '../../src/session/registry.js'

const ctx: HandlerCtx = {
  registry: {} as SessionRegistry,
  requestId: 'test-request-id',
}

beforeEach(() => vi.clearAllMocks())

describe('pull-request/view', () => {
  it('returns the real-time snapshot for the submitted URL', async () => {
    view.mockResolvedValue({
      title: 'PR cards',
      state: 'open',
      author: 'code1',
      is_draft: false,
      head: { label: 'feature/pr', sha: 'abc' },
      base: { label: 'main' },
      updated_at: 1,
      checks: [],
      review_decision: 'approved',
      mergeable: true,
      merge_state: 'mergeable',
      behind: 0,
    })

    await expect(
      handlePullRequestView(ctx, { url: 'https://github.com/acme/app/pull/12?tab=checks' }),
    ).resolves.toMatchObject({ title: 'PR cards', state: 'open', behind: 0 })
    expect(view).toHaveBeenCalledWith('https://github.com/acme/app/pull/12?tab=checks')
  })

  it('rejects unsupported URLs before running a platform CLI', async () => {
    await expect(
      handlePullRequestView(ctx, { url: 'https://example.test/pr/12' }),
    ).rejects.toMatchObject({
      code: 'UnsupportedPullRequestPlatform',
    })
    expect(view).not.toHaveBeenCalled()
  })

  it('returns platform and actionable reason when the required binary is unavailable', async () => {
    const { PullRequestCliUnavailableError } = await import(
      '../../src/services/pull-request-adapters.js'
    )
    view.mockRejectedValue(new PullRequestCliUnavailableError('gitee'))

    await expect(
      handlePullRequestView(ctx, { url: 'https://gitee.com/acme/app/pulls/12' }),
    ).rejects.toMatchObject({
      code: 'PullRequestViewFailed',
      data: { platform: 'gitee', reason: 'not_installed' },
    })
  })
})

describe('pull-request/merge', () => {
  it('exposes the merge RPC method name', () => {
    expect(Methods.pullRequest.merge).toBe('pull-request/merge')
  })

  it('returns the structured merge outcome for one explicit task and URL', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo_1', stage: 'reviewing' } as never)
    merge.mockResolvedValue({
      outcome: 'merged',
      cli_succeeded: true,
      cli_failure_reason: null,
      snapshot: {
        title: 'PR cards',
        state: 'merged',
        author: 'code1',
        is_draft: false,
        head: { label: 'feature/pr', sha: 'abc' },
        base: { label: 'main' },
        updated_at: 1,
        checks: [],
        review_decision: 'approved',
        mergeable: false,
        merge_state: 'blocked',
        behind: 0,
      },
      diagnostic: null,
    })

    await expect(
      handlePullRequestMerge(ctx, {
        task_id: 'repo_1',
        url: 'https://github.com/acme/app/pull/12?tab=checks',
        author_type: 'human',
      }),
    ).resolves.toMatchObject({ outcome: 'merged', cli_succeeded: true })
    expect(merge).toHaveBeenCalledWith('repo_1', 'https://github.com/acme/app/pull/12?tab=checks')
  })

  it('rejects a missing task before starting a merge attempt', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)

    await expect(
      handlePullRequestMerge(ctx, {
        task_id: 'missing',
        url: 'https://github.com/acme/app/pull/12',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'TaskNotFound' })
    expect(merge).not.toHaveBeenCalled()
  })

  it('rejects agent author_type and unsupported URLs before starting a merge attempt', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo_1' } as never)

    await expect(
      handlePullRequestMerge(ctx, {
        task_id: 'repo_1',
        url: 'https://github.com/acme/app/pull/12',
        author_type: 'agent',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
    await expect(
      handlePullRequestMerge(ctx, {
        task_id: 'repo_1',
        url: 'https://example.test/pr/12',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'UnsupportedPullRequestPlatform' })
    expect(merge).not.toHaveBeenCalled()
  })

  it('reports an unconfirmed platform state with both command and refresh facts', async () => {
    const { PullRequestPostViewError } = await import('../../src/services/pull-request-merge.js')
    vi.mocked(getTask).mockReturnValue({ id: 'repo_1' } as never)
    merge.mockRejectedValue(
      new PullRequestPostViewError(
        false,
        'refresh unavailable',
        'merge command timed out',
        'timeout',
      ),
    )

    await expect(
      handlePullRequestMerge(ctx, {
        task_id: 'repo_1',
        url: 'https://github.com/acme/app/pull/12',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({
      code: 'PullRequestMergeFailed',
      data: {
        phase: 'post_view',
        cli_succeeded: false,
        cli_diagnostic: 'merge command timed out',
        cli_failure_reason: 'timeout',
        diagnostic: 'refresh unavailable',
      },
    })
  })
})
