import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DAEMON_TUNNEL_AUTHORITY } from '../../src/daemon-tunnel.js'
import { SEAM_SESSION_ID } from '../fixtures/seam-payload.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

let harness: DaemonSeamHarness
beforeAll(async () => {
  harness = await startDaemonSeamHarness()
  await harness.waitForReachable(20000)
}, 30000)
afterAll(async () => {
  await harness?.stop()
})

describe('tunnel close without client handshake', () => {
  it('errors an in-flight body promptly when the server terminates the tunnel', async () => {
    const response = await harness.registry.fetcherFor(harness.computerId)(
      `http://${DAEMON_TUNNEL_AUTHORITY}/api/daemon/session/messagesStream`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: SEAM_SESSION_ID, afterSeq: 0 }),
      },
    )
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    await reader.read()
    const started = Date.now()
    harness.registry.disconnect(harness.computerId)
    let failed = false
    try {
      while (!(await reader.read()).done) {
        // keep draining until the session is torn down
      }
    } catch {
      failed = true
    }
    expect(failed).toBe(true)
    expect(Date.now() - started).toBeLessThan(2000)
  }, 10_000)
})
