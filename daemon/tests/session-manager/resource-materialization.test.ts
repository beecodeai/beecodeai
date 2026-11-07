import { describe, expect, it, vi } from 'vitest'
import { RpcError } from '../../src/errors'
import {
  classifyServerResourceError,
  materializeResource,
  ResourceMaterializationError,
} from '../../src/session-manager/resource-materialization'
import {
  ServerRequestError,
  ServerRequestTimeoutError,
} from '../../src/session-manager/server-client'

describe('materializeResource', () => {
  it('classifies Server 4xx as deterministic and Server 5xx as temporary', () => {
    expect(
      classifyServerResourceError(new ServerRequestError('ObjectNotFound', 404)),
    ).toMatchObject({ reason: 'not_found', retryable: false })
    expect(classifyServerResourceError(new ServerRequestError('InternalError', 500))).toMatchObject(
      { reason: 'remote_transient', retryable: true },
    )
    expect(classifyServerResourceError(new RpcError('PermissionDenied', 'denied'))).toMatchObject({
      reason: 'invalid_config',
      retryable: false,
    })
    expect(classifyServerResourceError(new RpcError('PayloadTooLarge', 'too large'))).toMatchObject(
      { reason: 'too_large', retryable: false },
    )
  })

  it('does not retry a deterministic failure', async () => {
    const operation = vi.fn(async () => {
      throw new ResourceMaterializationError('not_found', false)
    })
    const sleep = vi.fn()

    await expect(materializeResource(operation, { sleep })).resolves.toEqual({
      status: 'failed',
      reason: 'not_found',
    })
    expect(operation).toHaveBeenCalledOnce()
    expect(sleep).not.toHaveBeenCalled()
  })

  it('retries a temporary failure exactly once after 100ms', async () => {
    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new ResourceMaterializationError('network', true))
      .mockResolvedValueOnce('ready')
    const delays: number[] = []

    await expect(
      materializeResource(operation, { sleep: async (delay) => void delays.push(delay) }),
    ).resolves.toEqual({ status: 'ready', value: 'ready' })
    expect(delays).toEqual([100])
    expect(operation).toHaveBeenCalledTimes(2)
  })

  it('treats a server request timeout as a retryable timeout', async () => {
    expect(
      classifyServerResourceError(new ServerRequestTimeoutError('服务器响应超时')),
    ).toMatchObject({ reason: 'timeout', retryable: true })

    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new ServerRequestTimeoutError('服务器响应超时'))
      .mockResolvedValueOnce('ready')
    await expect(materializeResource(operation, { sleep: async () => {} })).resolves.toEqual({
      status: 'ready',
      value: 'ready',
    })
    expect(operation).toHaveBeenCalledTimes(2)
  })

  it('propagates cancellation instead of rendering it as a resource failure', async () => {
    const abort = new AbortController()
    abort.abort()

    await expect(
      materializeResource(async () => 'unused', { signal: abort.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})
