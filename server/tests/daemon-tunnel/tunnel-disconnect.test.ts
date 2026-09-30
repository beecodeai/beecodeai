import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DAEMON_TUNNEL_AUTHORITY } from '../../src/daemon-tunnel.js'
import { SEAM_SESSION_ID } from '../fixtures/daemon-seam/payload.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

/**
 * 接缝合同：daemon 在响应体传输中途掉线（生产为进程崩溃/断网）时，
 * Server 侧读取响应体必须失败，而不是把半截响应当成正常结束
 * （与直接 HTTP 的 SocketError 对齐）。fixture 承载 messagesStream（无 content-length 的流式响应）。
 */
let harness: DaemonSeamHarness
beforeAll(async () => {
  harness = await startDaemonSeamHarness({ computerId: 4270 })
  await harness.waitForReachable(20000)
}, 30000)
afterAll(async () => {
  await harness?.stop()
})

describe('隧道掉线 mid-body 收口', () => {
  it('errors the response body instead of silently ending when the daemon dies mid-stream', async () => {
    const response = await harness.registry.fetcherFor(harness.computerId)(
      `http://${DAEMON_TUNNEL_AUTHORITY}/api/daemon/session/messagesStream`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: SEAM_SESSION_ID, afterSeq: 0 }),
      },
    )
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    process.kill(harness.daemonPid as number, 'SIGKILL')
    const outcome = await Promise.race([
      reader.read().then(
        (result) => `done:${result.done}`,
        (error: Error) => `error:${error.message}`,
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('HUNG'), 5000)),
    ])
    expect(outcome).toBe('error:TunnelStreamClosed')
  }, 30000)
})
