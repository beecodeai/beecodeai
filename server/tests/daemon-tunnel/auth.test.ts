import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { type DaemonSeamHarness, seamToken, startDaemonSeamHarness } from './harness.js'

let harness: DaemonSeamHarness
beforeAll(async () => {
  harness = await startDaemonSeamHarness({ spawnDaemon: false })
})
afterAll(async () => {
  await harness?.stop()
})

function waitClose(headers: Record<string, string>): Promise<{ code: number; reason: string }> {
  const ws = new WebSocket(harness.wsUrl, { headers })
  return new Promise((resolve) => {
    ws.on('error', () => {})
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }))
  })
}

describe('daemon tunnel authentication close codes', () => {
  it('rejects a malformed Computer credential with 4401', async () => {
    const result = await waitClose({
      authorization: 'Computer nonsense',
      'x-beecodeai-instance-id': 'inst',
    })
    expect(result.code).toBe(4401)
  })

  it('rejects an unknown Computer token with 4401', async () => {
    const result = await waitClose({
      authorization: `Computer ${seamToken(999)}`,
      'x-beecodeai-instance-id': 'inst',
    })
    expect(result.code).toBe(4401)
  })

  it('rejects a missing instance id with 4401', async () => {
    const result = await waitClose({ authorization: `Computer ${harness.token}` })
    expect(result.code).toBe(4401)
  })

  it('rejects a deleted Computer with 4403', async () => {
    await harness.target.query('UPDATE "computers" SET "deletedAt" = 2 WHERE "id" = $1', [
      harness.computerId,
    ])
    const result = await waitClose({
      authorization: `Computer ${harness.token}`,
      'x-beecodeai-instance-id': 'inst',
    })
    expect(result.code).toBe(4403)
  })
})
