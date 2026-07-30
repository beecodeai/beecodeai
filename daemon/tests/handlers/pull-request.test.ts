import { beforeEach, describe, expect, it, vi } from 'vitest'

const view = vi.hoisted(() => vi.fn())

vi.mock('../../src/services/pull-request-view.js', () => ({
  PullRequestViewService: class {
    view = view
  },
  UnsupportedPullRequestUrlError: class UnsupportedPullRequestUrlError extends Error {},
  PullRequestCliUnavailableError: class PullRequestCliUnavailableError extends Error {},
}))

import { handlePullRequestView } from '../../src/handlers/pull-request.js'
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
})
