import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { DAEMON_TUNNEL_AUTHORITY } from '../../src/daemon-tunnel.js'
import { SEAM_BINARY_PAYLOAD, SEAM_SESSION_ID } from '../fixtures/seam-payload.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

const tunnelUrl = (path: string) => `http://${DAEMON_TUNNEL_AUTHORITY}${path}`

let harness: DaemonSeamHarness
beforeAll(async () => {
  harness = await startDaemonSeamHarness()
  await harness.waitForReachable(20000)
}, 30000)
afterAll(async () => {
  await harness?.stop()
})

async function readFirstSseEvent(
  stream: ReadableStream<Uint8Array>,
  timeoutMs = 8000,
): Promise<{ text: string; reader: ReadableStreamDefaultReader<Uint8Array> }> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const deadline = Date.now() + timeoutMs
  while (!text.includes('\n\n')) {
    if (Date.now() > deadline) {
      await reader.cancel().catch(() => {})
      throw new Error(`timeout reading SSE; got ${JSON.stringify(text)}`)
    }
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  return { text, reader }
}

function openMessagesStream(): Promise<Response> {
  return harness.registry.fetcherFor(harness.computerId)(
    tunnelUrl('/api/daemon/session/messagesStream'),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: SEAM_SESSION_ID, afterSeq: 0 }),
    },
  )
}

describe('walking skeleton: real Node h2 client over WS <-> real Bun Hono app.fetch', () => {
  it('unary: computer/verify round-trips through the real daemon router', async () => {
    const response = await harness.registry.fetcherFor(harness.computerId)(
      tunnelUrl('/api/daemon/computer/verify'),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ computerId: harness.computerId, instanceId: harness.instanceId }),
      },
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
  })

  it('SSE: messagesStream replays the real message store', async () => {
    const response = await openMessagesStream()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const { text, reader } = await readFirstSseEvent(response.body!)
    expect(text).toContain('event: session-message')
    expect(text).toContain('seam-replay')
    await reader.cancel().catch(() => {})
  })

  it('binary: workfile/read keeps explicit content-length and body bytes', async () => {
    const response = await harness.registry.fetcherFor(harness.computerId)(
      tunnelUrl('/api/daemon/workfile/read'),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ canonicalPath: '/seam/file.bin' }),
      },
    )
    expect(response.status).toBe(200)
    const expected = Buffer.from(SEAM_BINARY_PAYLOAD, 'utf8')
    expect(response.headers.get('content-length')).toBe(String(expected.length))
    const bytes = Buffer.from(await response.arrayBuffer())
    const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex')
    expect(sha(bytes)).toBe(sha(expected))
  })

  it('cancel: consumer cancel sends RST_STREAM and aborts the daemon-side stream', async () => {
    const response = await openMessagesStream()
    const { text, reader } = await readFirstSseEvent(response.body!)
    expect(text).toContain('seam-replay')
    await reader.cancel()
    const aborted = await harness.waitForDaemonLine('SEAM_ABORTED', 5000)
    expect(aborted).toContain('/api/daemon/session/messagesStream')
  })

  it('multiplexes concurrent unary streams over one h2 session', async () => {
    const fetchTunnel = harness.registry.fetcherFor(harness.computerId)
    const statuses = await Promise.all(
      Array.from({ length: 24 }, () =>
        fetchTunnel(tunnelUrl('/api/daemon/computer/verify'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ computerId: harness.computerId, instanceId: harness.instanceId }),
        }).then(async (response) => {
          await response.json()
          return response.status
        }),
      ),
    )
    expect(statuses).toEqual(Array.from({ length: 24 }, () => 200))
    expect(harness.registry.inflightStats(harness.computerId)).toEqual({
      inflightRpc: 0,
      queuedRpc: 0,
      subscriptions: 0,
    })
  })

  it('CAS: persists instanceId/lastSeenAt on tunnel registration', async () => {
    const [row] = await harness.target.query<{
      instanceId: string | null
      lastSeenAt: Date | null
      platform: string | null
    }>('SELECT "instanceId","lastSeenAt","platform" FROM "computers" WHERE "id" = $1', [
      harness.computerId,
    ])
    expect(row?.instanceId).toBe(harness.instanceId)
    expect(row?.lastSeenAt).not.toBeNull()
    expect(row?.platform).toBe(process.platform)
  })

  it('supersedes a different live instanceId with close code 4409', async () => {
    const result = await new Promise<{ code: number }>((resolve) => {
      const ws = new WebSocket(harness.wsUrl, {
        headers: {
          authorization: `Computer ${harness.token}`,
          'x-beecodeai-instance-id': 'inst-seam-other',
        },
      })
      ws.on('error', () => {})
      ws.on('close', (code) => resolve({ code }))
    })
    expect(result.code).toBe(4409)
  })
})

describe('B17: synchronous h2 read-end attach survives a slow probe/CAS', () => {
  it('keeps the tunnel usable when registration is delayed', async () => {
    const slow = await startDaemonSeamHarness({
      computerId: 4243,
      instanceId: 'inst-seam-b17',
      registryOptions: {
        beforeProbe: async () => {
          await sleep(250)
        },
      },
    })
    try {
      await slow.waitForDaemonLine('SEAM_READY', 10000)
      await slow.waitForReachable(20000)
      const response = await slow.registry.fetcherFor(slow.computerId)(
        tunnelUrl('/api/daemon/computer/verify'),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ computerId: slow.computerId, instanceId: slow.instanceId }),
        },
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ success: true })
    } finally {
      await slow.stop()
    }
  }, 30000)
})

describe('registration ordering: commit before readiness probe', () => {
  it('persists the new instanceId before the readiness probe runs', async () => {
    let harness: DaemonSeamHarness | null = null
    let observed: string | null | undefined
    const started = await startDaemonSeamHarness({
      computerId: 4251,
      instanceId: 'inst-order-1',
      registryOptions: {
        beforeProbe: async () => {
          while (harness === null) await sleep(1)
          const [row] = await harness.target.query<{ instanceId: string | null }>(
            'SELECT "instanceId" FROM "computers" WHERE "id" = $1',
            [harness.computerId],
          )
          observed = row?.instanceId ?? null
        },
      },
    })
    harness = started
    try {
      await harness.waitForReachable(20000)
      // 旧顺序（probe 先于持久化）在这里观察到 NULL；这是修复的核心不变量。
      expect(observed).toBe(harness.instanceId)
    } finally {
      await harness.stop()
    }
  }, 30000)
})

describe('registration rollback: rejected readiness probe restores the previous instance', () => {
  it('reverts instanceId and lastReportSeq after a rejected probe', async () => {
    let harness: DaemonSeamHarness | null = null
    let observedAfterPersist: string | null | undefined
    const started = await startDaemonSeamHarness({
      computerId: 4252,
      instanceId: 'inst-next',
      initialInstanceId: 'inst-prev',
      initialLastReportSeq: 7,
      // 让 fixture 的 computer/verify 身份不匹配，制造 probe 失败。
      extraEnv: { SEAM_VERIFY_INSTANCE_ID: 'inst-mismatch' },
      registryOptions: {
        beforeProbe: async () => {
          while (harness === null) await sleep(1)
          const [row] = await harness.target.query<{ instanceId: string | null }>(
            'SELECT "instanceId" FROM "computers" WHERE "id" = $1',
            [harness.computerId],
          )
          observedAfterPersist = row?.instanceId ?? null
        },
      },
    })
    harness = started
    try {
      const seenDeadline = Date.now() + 15000
      while (observedAfterPersist === undefined && Date.now() < seenDeadline) await sleep(20)
      expect(observedAfterPersist).toBe('inst-next')

      const revertDeadline = Date.now() + 15000
      let row: { instanceId: string | null; lastReportSeq: string | number } | undefined
      while (Date.now() < revertDeadline) {
        ;[row] = await harness.target.query<{
          instanceId: string | null
          lastReportSeq: string | number
        }>('SELECT "instanceId","lastReportSeq" FROM "computers" WHERE "id" = $1', [
          harness.computerId,
        ])
        if (row?.instanceId === 'inst-prev') break
        await sleep(20)
      }
      expect(row?.instanceId).toBe('inst-prev')
      expect(Number(row?.lastReportSeq)).toBe(7)
      expect(harness.registry.isReachable(harness.computerId)).toBe(false)
    } finally {
      await harness.stop()
    }
  }, 30000)

  it('rejects registration and reverts instanceId when the readiness probe times out', async () => {
    let harness: DaemonSeamHarness | null = null
    let observedAfterPersist: string | null | undefined
    const started = await startDaemonSeamHarness({
      computerId: 4252,
      instanceId: 'inst-timeout',
      initialInstanceId: 'inst-prev',
      initialLastReportSeq: 7,
      // fixture 对 computer/verify 永不回包：只有 probe 自己的超时能结束这次注册。
      extraEnv: { SEAM_HANG_PATH: '/api/daemon/computer/verify' },
      registryOptions: {
        readyProbeTimeoutMs: 50,
        beforeProbe: async () => {
          while (harness === null) await sleep(1)
          const [row] = await harness.target.query<{ instanceId: string | null }>(
            'SELECT "instanceId" FROM "computers" WHERE "id" = $1',
            [harness.computerId],
          )
          observedAfterPersist = row?.instanceId ?? null
        },
      },
    })
    harness = started
    try {
      // 先证明 probe 确实发到了 fixture 并挂住，而不是根本没发。
      await harness.waitForDaemonLine('SEAM_HANG /api/daemon/computer/verify', 15000)

      const seenDeadline = Date.now() + 15000
      while (observedAfterPersist === undefined && Date.now() < seenDeadline) await sleep(20)
      expect(observedAfterPersist).toBe('inst-timeout')

      const revertDeadline = Date.now() + 15000
      let row: { instanceId: string | null; lastReportSeq: string | number } | undefined
      while (Date.now() < revertDeadline) {
        ;[row] = await harness.target.query<{
          instanceId: string | null
          lastReportSeq: string | number
        }>('SELECT "instanceId","lastReportSeq" FROM "computers" WHERE "id" = $1', [
          harness.computerId,
        ])
        if (row?.instanceId === 'inst-prev') break
        await sleep(20)
      }
      expect(row?.instanceId).toBe('inst-prev')
      expect(Number(row?.lastReportSeq)).toBe(7)
      expect(harness.registry.isReachable(harness.computerId)).toBe(false)
    } finally {
      await harness.stop()
    }
  }, 30000)
})

describe('registration guard: concurrent takeover during probe is not clobbered', () => {
  it('keeps the later instance entry when another instance registers during the probe', async () => {
    let signalFirstPersisted!: () => void
    const firstPersisted = new Promise<void>((resolve) => {
      signalFirstPersisted = resolve
    })
    let releaseFirstProbe!: () => void
    const holdFirstProbe = new Promise<void>((resolve) => {
      releaseFirstProbe = resolve
    })
    // inst-first 落库后挂起它的 probe；测试据此再启动 inst-second，注册顺序由信号保证，
    // 不再依赖固定延时（负载下会让 CAS 结果翻转，见任务 43923）。
    const harness = await startDaemonSeamHarness({
      computerId: 4253,
      instanceId: 'inst-first',
      registryOptions: {
        beforeProbe: async ({ instanceId }) => {
          if (instanceId !== 'inst-first') return
          signalFirstPersisted()
          await holdFirstProbe
        },
      },
    })
    try {
      await firstPersisted
      harness.startConcurrentDaemon('inst-second')
      const readyDeadline = Date.now() + 20000
      while (!harness.registry.isReachable(harness.computerId) && Date.now() < readyDeadline)
        await sleep(10)
      expect(harness.registry.isReachable(harness.computerId)).toBe(true)
      releaseFirstProbe()
      // inst-first 的注册在 probe 后必须放弃并断开；等它退出再断言，避免读到中间态。
      await harness.waitForDaemonExit(10000)
      const response = await harness.registry.fetcherFor(harness.computerId)(
        tunnelUrl('/api/daemon/status'),
      )
      expect(response.status).toBe(200)
      const body = (await response.json()) as { instanceId?: string }
      expect(body.instanceId).toBe('inst-second')
      expect(harness.registry.isReachable(harness.computerId)).toBe(true)
    } finally {
      await harness.stop()
    }
  }, 30000)
})

describe('reconnect publishes online reachability', () => {
  it('publishes an online computer.updated after a restarted daemon re-registers', async () => {
    const harness = await startDaemonSeamHarness({ computerId: 4281 })
    try {
      await harness.waitForReachable(20000)
      harness.reachabilityEvents.length = 0
      await harness.restartDaemon('inst-next')
      await harness.waitForReachable(20000)
      expect(harness.registry.isReachable(harness.computerId)).toBe(true)
      expect(harness.reachabilityEvents).toContainEqual({
        type: 'computer.updated',
        computerId: harness.computerId,
        tunnelReachable: true,
      })
    } finally {
      await harness.stop()
    }
  }, 30000)
})
