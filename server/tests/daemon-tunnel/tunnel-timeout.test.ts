import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DaemonClient } from '../../src/daemon-client.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

/**
 * 反向隧道超时的接缝合同：真实 registry + 真实 Bun fixture daemon 挂起某个 RPC。
 * 缺陷形态：createTunnelFetch 对 abort 不收口 ⇒ DaemonClient 的 deadline 失效、
 * 调用方永不返回、fetchViaTunnel 的 inflight 槽永久泄漏。
 */
let harness: DaemonSeamHarness
beforeAll(async () => {
  harness = await startDaemonSeamHarness({
    computerId: 4260,
    extraEnv: { SEAM_HANG_PATH: '/api/daemon/status' },
  })
  await harness.waitForReachable(20000)
}, 30000)
afterAll(async () => {
  await harness?.stop()
})

/** 上限守卫：未收口时快速失败，不让用例挂满 vitest 超时。 */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'HUNG'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<'HUNG'>((resolve) => {
        timer = setTimeout(() => resolve('HUNG'), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

describe('tunnel timeout 收口与 inflight 槽释放', () => {
  it('repeated DaemonTimeout settles and leaves inflightRpc at 0', async () => {
    const client = new DaemonClient({ timeoutMs: 300, transport: harness.registry })
    for (let i = 0; i < 3; i += 1) {
      const outcome = await within(
        client
          .daemonStatus(harness.computerId, `timeout-${i}`)
          .then(() => 'resolved')
          .catch((error: { code?: string }) => `rejected:${error.code}`),
        3000,
      )
      expect(outcome).toBe('rejected:DaemonTimeout')
      expect(harness.registry.inflightStats(harness.computerId)).toEqual({
        inflightRpc: 0,
        queuedRpc: 0,
        subscriptions: 0,
      })
    }
  }, 20000)

  it('the tunnel still serves a normal RPC after repeated timeouts', async () => {
    const client = new DaemonClient({ timeoutMs: 300, transport: harness.registry })
    const seen = await within(
      client.verify(
        harness.computerId,
        { computerId: harness.computerId, instanceId: harness.instanceId },
        'verify-after-timeout',
      ),
      5000,
    )
    expect(seen).toEqual({ success: true })
    expect(harness.registry.inflightStats(harness.computerId).inflightRpc).toBe(0)
  }, 20000)
})
