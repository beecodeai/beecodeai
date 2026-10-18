import { describe, expect, it, vi } from 'vitest'
import { requestContextReset } from '../../src/session-manager/context-reset-request'
import { ServerRequestError } from '../../src/session-manager/server-client'

const params = {
  sessionId: 1,
  taskId: 1,
  agentId: 1,
  compactionCount: 2,
  contextWindow: null,
  reloadEstimate: null,
}

describe('requestContextReset', () => {
  it('可重试错误重试后成功', async () => {
    const client = {
      contextReset: vi
        .fn()
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValueOnce({ status: 'reset' }),
    }
    const outcome = await requestContextReset(client as never, params)
    expect(outcome).toEqual({ kind: 'reset' })
    expect(client.contextReset).toHaveBeenCalledTimes(2)
  })

  it('终止码不重试，直接 failed', async () => {
    const client = {
      contextReset: vi
        .fn()
        .mockRejectedValue(new ServerRequestError('SessionNotFound', 404, 'gone')),
    }
    const outcome = await requestContextReset(client as never, params)
    expect(outcome).toEqual({ kind: 'failed', reason: 'gone' })
    expect(client.contextReset).toHaveBeenCalledTimes(1)
  })

  it('可重试错误耗尽 [100,500,1000] 共 4 次后 failed', async () => {
    const client = { contextReset: vi.fn().mockRejectedValue(new Error('still down')) }
    const outcome = await requestContextReset(client as never, params)
    expect(outcome.kind).toBe('failed')
    expect(client.contextReset).toHaveBeenCalledTimes(4)
  })
})
