import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

const mergeResponse = {
  outcome: 'merged',
  cliSucceeded: true,
  cliFailureReason: null,
  diagnostic: null,
  snapshot: null,
}

describe('pr task selection', () => {
  it('sends an explicit --task-id for merge and view', async () => {
    const merge = await runWithJsonResponse(
      ['pr', 'merge', '--url', 'https://github.com/acme/repo/pull/42', '--task-id', '5'],
      mergeResponse,
    )
    expect(merge.result.exitCode).toBe(0)
    expect(merge.requests).toHaveLength(1)
    expect(merge.requests[0].body).toEqual({
      taskId: 5,
      url: 'https://github.com/acme/repo/pull/42',
    })

    const view = await runWithJsonResponse(
      ['pr', 'view', '--url', 'https://github.com/acme/repo/pull/42', '--task-id', '5'],
      {},
    )
    expect(view.result.exitCode).toBe(0)
    expect(view.requests[0].body).toEqual({
      taskId: 5,
      url: 'https://github.com/acme/repo/pull/42',
    })
  })

  it('falls back to the caller task when --task-id is omitted', async () => {
    const merge = await runWithJsonResponse(
      ['pr', 'merge', '--url', 'https://github.com/acme/repo/pull/42'],
      mergeResponse,
    )
    expect(merge.result.exitCode).toBe(0)
    expect(merge.requests[0].body).toEqual({
      taskId: 1019,
      url: 'https://github.com/acme/repo/pull/42',
    })
  })
})
