import { beforeEach, describe, expect, it, vi } from 'vitest'

const view = vi.hoisted(() => vi.fn())
const merge = vi.hoisted(() => vi.fn())
const upsertPullRequestSnapshot = vi.hoisted(() => vi.fn())

vi.mock('../../src/db/pull-requests.js', () => ({ upsertPullRequestSnapshot }))
vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))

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

beforeEach(() => {
  vi.clearAllMocks()
  view.mockReset()
  merge.mockReset()
  upsertPullRequestSnapshot.mockReset()
  upsertPullRequestSnapshot.mockReturnValue({ last_refreshed_at: 1_234 })
  vi.mocked(getTask).mockReset()
})

describe('pull-request/view', () => {
  it('returns the real-time snapshot for the submitted URL', async () => {
    const snapshot = {
      title: 'PR cards',
      state: 'open',
      author: 'code1',
      is_draft: false,
      head: { label: 'feature/pr', sha: 'abc' },
      base: { label: 'main' },
      updated_at: 1,
      mergeable: true,
      merge_state: 'mergeable',
      merge_conditions: [{ level: 'success', text: '审查已通过' }],
    }
    view.mockResolvedValue(snapshot)

    await expect(
      handlePullRequestView(ctx, { url: 'https://github.com/acme/app/pull/12?tab=checks' }),
    ).resolves.toMatchObject({
      title: 'PR cards',
      state: 'open',
      mergeable: true,
      last_refreshed_at: 1_234,
    })
    expect(view).toHaveBeenCalledWith('https://github.com/acme/app/pull/12?tab=checks')
    expect(upsertPullRequestSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        canonical_url: 'https://github.com/acme/app/pull/12',
        number: 12,
      }),
      snapshot,
      expect.any(Number),
    )
  })

  it('does not persist a platform response that fails outbound validation', async () => {
    view.mockResolvedValue({ title: '', state: 'open' })

    await expect(
      handlePullRequestView(ctx, { url: 'https://github.com/acme/app/pull/12' }),
    ).rejects.toBeDefined()
    expect(upsertPullRequestSnapshot).not.toHaveBeenCalled()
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
  const agentParams = {
    task_id: 'repo_1',
    url: 'https://github.com/acme/app/pull/12',
    author_id: 'code1',
    author_type: 'agent' as const,
    author_task_id: 'repo_1',
  }

  const activeTask = {
    id: 'repo_1',
    status: 'open',
    workflow_stage: 'developing',
    privileged_mode: false,
    agent_ids: ['code1', 'review1'],
    executor_agent_id: 'code1',
  }

  it('exposes the merge RPC method name', () => {
    expect(Methods.pullRequest.merge).toBe('pull-request/merge')
  })

  it('returns the structured merge outcome for one explicit task and URL', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo_1', workflow_stage: 'reviewing' } as never)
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
        mergeable: false,
        merge_state: 'terminal',
        merge_conditions: [],
      },
      diagnostic: null,
    })

    await expect(
      handlePullRequestMerge(ctx, {
        task_id: 'repo_1',
        url: 'https://github.com/acme/app/pull/12?tab=checks',
        author_type: 'human',
      }),
    ).resolves.toMatchObject({
      outcome: 'merged',
      cli_succeeded: true,
      snapshot: { state: 'merged', last_refreshed_at: 1_234 },
    })
    expect(merge).toHaveBeenCalledWith('repo_1', 'https://github.com/acme/app/pull/12?tab=checks')
    expect(upsertPullRequestSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ canonical_url: 'https://github.com/acme/app/pull/12' }),
      expect.objectContaining({ state: 'merged', merge_state: 'terminal' }),
      expect.any(Number),
    )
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

  it('rejects unsupported URLs before starting a merge attempt', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo_1' } as never)

    await expect(
      handlePullRequestMerge(ctx, {
        task_id: 'repo_1',
        url: 'https://example.test/pr/12',
        author_type: 'human',
      }),
    ).rejects.toMatchObject({ code: 'UnsupportedPullRequestPlatform' })
    expect(merge).not.toHaveBeenCalled()
  })

  it('requires an agent merge to originate from the same task context', async () => {
    vi.mocked(getTask).mockReturnValue(activeTask as never)

    await expect(
      handlePullRequestMerge(ctx, { ...agentParams, author_task_id: 'repo_other' }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
    expect(merge).not.toHaveBeenCalled()
  })

  it('requires the task to be open and the agent to be active', async () => {
    vi.mocked(getTask).mockReturnValue({ ...activeTask, status: 'closed' } as never)
    await expect(handlePullRequestMerge(ctx, agentParams)).rejects.toMatchObject({
      code: 'TaskClosed',
    })

    vi.mocked(getTask).mockReturnValue({ ...activeTask, agent_ids: ['review1'] } as never)
    await expect(handlePullRequestMerge(ctx, agentParams)).rejects.toMatchObject({
      code: 'PermissionDenied',
    })
    expect(merge).not.toHaveBeenCalled()
  })

  it('allows only the executor agent to merge', async () => {
    vi.mocked(getTask).mockReturnValue({ ...activeTask, executor_agent_id: 'review1' } as never)

    await expect(handlePullRequestMerge(ctx, agentParams)).rejects.toMatchObject({
      code: 'PermissionDenied',
    })
    expect(merge).not.toHaveBeenCalled()
  })

  it('requires privilege for an executor merging into a protected branch', async () => {
    vi.mocked(getTask).mockReturnValue(activeTask as never)
    merge.mockImplementation(async (_taskId, _url, authorize) => {
      await authorize({ base: { label: 'main' } })
    })

    await expect(handlePullRequestMerge(ctx, agentParams)).rejects.toMatchObject({
      code: 'PermissionDenied',
    })
  })

  it('allows the privileged executor to merge a protected branch', async () => {
    vi.mocked(getTask).mockReturnValue({ ...activeTask, privileged_mode: true } as never)
    const result = {
      outcome: 'merged',
      cli_succeeded: true,
      cli_failure_reason: null,
      snapshot: {
        title: 'PR cards',
        state: 'merged',
        author: 'code1',
        is_draft: false,
        head: { label: 'feature/pr', sha: 'abc' },
        base: { label: 'developer' },
        updated_at: 1,
        mergeable: false,
        merge_state: 'terminal',
        merge_conditions: [],
      },
      diagnostic: null,
    }
    merge.mockImplementation(async (_taskId, _url, authorize) => {
      await authorize(result.snapshot)
      return result
    })

    await expect(handlePullRequestMerge(ctx, agentParams)).resolves.toEqual({
      ...result,
      snapshot: { ...result.snapshot, last_refreshed_at: 1_234 },
    })
  })

  it.each([
    ['task closed', { status: 'closed' }],
    ['executor changed', { executor_agent_id: 'review1' }],
    ['executor paused', { agent_ids: ['review1'] }],
    ['privilege exited', { privileged_mode: false }],
  ])('revalidates %s immediately before a protected merge', async (_name, change) => {
    vi.mocked(getTask)
      .mockReturnValueOnce({ ...activeTask, privileged_mode: true } as never)
      .mockReturnValueOnce({ ...activeTask, privileged_mode: true, ...change } as never)
    merge.mockImplementation(async (_taskId, _url, authorize) => {
      await authorize({ base: { label: 'main' } })
    })

    await expect(handlePullRequestMerge(ctx, agentParams)).rejects.toMatchObject({
      code: 'PermissionDenied',
    })
  })

  it('allows the executor to merge a non-protected target branch in any stage', async () => {
    vi.mocked(getTask).mockReturnValue(activeTask as never)
    const result = {
      outcome: 'merged',
      cli_succeeded: true,
      cli_failure_reason: null,
      snapshot: {
        title: 'BPR',
        state: 'merged',
        author: 'code1',
        is_draft: false,
        head: { label: 'child', sha: 'abc' },
        base: { label: 'task/parent' },
        updated_at: 1,
        mergeable: false,
        merge_state: 'terminal',
        merge_conditions: [],
      },
      diagnostic: null,
    }
    merge.mockImplementation(async (_taskId, _url, authorize) => {
      await authorize(result.snapshot)
      return result
    })

    await expect(handlePullRequestMerge(ctx, agentParams)).resolves.toEqual({
      ...result,
      snapshot: { ...result.snapshot, last_refreshed_at: 1_234 },
    })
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
