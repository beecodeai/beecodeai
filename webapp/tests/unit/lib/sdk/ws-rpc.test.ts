import { describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors.js'
import type { Logger } from '@/lib/sdk/logger.js'
import { WsRpc } from '@/lib/sdk/ws-rpc.js'

/**
 * AUTH-05：ws-rpc 服务端错误只把原始 message 放进 SdkError.message，
 * 错误码保留在 SdkError.code，message 不再拼「CODE: 」前缀。
 */
function makeLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  }
}

function connectedRpc() {
  const frames: Record<string, unknown>[] = []
  const rpc = new WsRpc({
    logger: makeLogger(),
    isConnected: () => true,
    send: (frame) => frames.push(frame),
  })
  return { rpc, frames }
}

describe('WsRpc — 服务端错误映射', () => {
  it('ok:false 时保留服务端 code，message 不带「CODE: 」前缀', async () => {
    const { rpc, frames } = connectedRpc()
    const promise = rpc.wsCall('subscribe', { sessionId: 1 })
    const requestId = frames[0].requestId as string

    rpc.dispatchResponse({
      type: 'subscribe-response',
      requestId,
      ok: false,
      error: { code: 'InvalidParams', message: '参数错误' },
    })

    await expect(promise).rejects.toBeInstanceOf(SdkError)
    const caught = await promise.catch((error: unknown) => error as SdkError)
    expect(caught).toBeInstanceOf(SdkError)
    expect(caught.code).toBe('InvalidParams')
    expect(caught.message).toBe('参数错误')
    expect(caught.message).not.toContain('InvalidParams: ')
  })

  it('error 缺 code 时落到 UnknownError，message 仍原样', async () => {
    const { rpc, frames } = connectedRpc()
    const promise = rpc.wsCall('unsubscribe', { sessionId: 2 })
    const requestId = frames[0].requestId as string

    rpc.dispatchResponse({
      type: 'unsubscribe-response',
      requestId,
      ok: false,
      error: { message: '失败' },
    })

    await expect(promise).rejects.toMatchObject({ code: 'UnknownError', message: '失败' })
  })

  it('error 缺 message 时给中文缺省且不丢 code', async () => {
    const { rpc, frames } = connectedRpc()
    const promise = rpc.wsCall('subscribe', { sessionId: 3 })
    const requestId = frames[0].requestId as string

    rpc.dispatchResponse({
      type: 'subscribe-response',
      requestId,
      ok: false,
      error: { code: 'SessionNotFound' },
    })

    await expect(promise).rejects.toMatchObject({ code: 'SessionNotFound', message: '未知错误' })
  })
})
