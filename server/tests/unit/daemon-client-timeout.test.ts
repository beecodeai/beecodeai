import { describe, expect, it } from 'vitest'
import { DaemonClient, type DaemonTransport } from '../../src/daemon-client.js'

/** 永不回包、但尊重 abort 的传输：只有客户端预算到点才能结束请求。 */
function hangingTransport(): DaemonTransport {
  return {
    fetcherFor: () =>
      ((_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        })) as typeof fetch,
    isReachable: () => true,
    recordSuccess: () => {},
  }
}

describe('DaemonClient 调用预算', () => {
  it('credentialCleanup 走客户端预算，不再固定 2 秒', async () => {
    // 旧实现把 2s 写死在这个方法上：客户端预算 20ms 时仍要等满 2s 才失败。
    const client = new DaemonClient({ timeoutMs: 20, transport: hangingTransport() })
    const startedAt = Date.now()

    await expect(client.credentialCleanup(1, 2, 3, 'rid')).rejects.toMatchObject({
      code: 'DaemonTimeout',
    })
    expect(Date.now() - startedAt).toBeLessThan(500)
  })
})
