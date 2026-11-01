import { setTimeout as sleep } from 'node:timers/promises'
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

describe('tunnel half-open', () => {
  it('errors the response body after keepalive misses when the daemon stops responding', async () => {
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
    const pid = harness.daemonPid
    if (!pid) throw new Error('daemon pid missing')
    process.kill(pid, 'SIGSTOP')
    let failed = false
    try {
      while (!(await reader.read()).done) {
        // keep draining until the tunnel closes
      }
    } catch {
      failed = true
    } finally {
      process.kill(pid, 'SIGCONT')
    }
    expect(failed).toBe(true)
    await sleep(50)
  }, 40_000)
})
