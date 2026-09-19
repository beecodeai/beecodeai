import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DAEMON_TUNNEL_AUTHORITY } from '../../src/daemon-tunnel.js'
import {
  SEAM_BINARY_PAYLOAD,
  SEAM_LARGE_PATH,
  SEAM_SESSION_ID,
  seamLargeDigest,
} from '../fixtures/daemon-seam/payload.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

const here = dirname(fileURLToPath(import.meta.url))
const clientFixture = join(here, '..', 'fixtures', 'daemon-seam', 'daemon-tunnel-client-main.ts')
const LARGE_BYTES = 256 * 1024 * 1024
const RSS_BOUND_BYTES = 200 * 1024 * 1024

const tunnelUrl = (path: string) => `http://${DAEMON_TUNNEL_AUTHORITY}${path}`

let harness: DaemonSeamHarness

beforeAll(async () => {
  harness = await startDaemonSeamHarness({
    fixtureFile: clientFixture,
    extraEnv: { SEAM_LARGE_BYTES: String(LARGE_BYTES) },
  })
  await harness.waitForDaemonLine('SEAM_REGISTERED', 30000)
  await harness.waitForReachable(20000)
}, 40000)

afterAll(async () => {
  await harness?.stop()
})

function daemonRssBytes(pid: number | undefined): number | null {
  if (!pid || process.platform !== 'linux') return null
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)
    return match ? Number(match[1]) * 1024 : null
  } catch {
    return null
  }
}

function tunnelFetch(path: string, body: unknown): Promise<Response> {
  return harness.registry.fetcherFor(harness.computerId)(tunnelUrl(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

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

describe('PR2: real Server tunnel infra <-> real Daemon tunnel client', () => {
  it('unary: computer/verify round-trips through the real client and router', async () => {
    const response = await tunnelFetch('/api/daemon/computer/verify', {
      computerId: harness.computerId,
      instanceId: harness.instanceId,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(harness.daemonLines.some((line) => line.startsWith('SEAM_REGISTERED'))).toBe(true)
  })

  it('SSE: messagesStream replays the real message store', async () => {
    const response = await tunnelFetch('/api/daemon/session/messagesStream', {
      sessionId: SEAM_SESSION_ID,
      afterSeq: 0,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const { text, reader } = await readFirstSseEvent(response.body!)
    expect(text).toContain('event: session-message')
    expect(text).toContain('seam-replay')
    await reader.cancel().catch(() => {})
  })

  it('binary: workfile/read keeps explicit content-length and body bytes', async () => {
    const response = await tunnelFetch('/api/daemon/workfile/read', {
      canonicalPath: '/seam/file.bin',
    })
    expect(response.status).toBe(200)
    const expected = Buffer.from(SEAM_BINARY_PAYLOAD, 'utf8')
    expect(response.headers.get('content-length')).toBe(String(expected.length))
    const bytes = Buffer.from(await response.arrayBuffer())
    const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex')
    expect(sha(bytes)).toBe(sha(expected))
  })

  it('cancel: consumer cancel releases the daemon-side stream', async () => {
    const response = await tunnelFetch('/api/daemon/workfile/read', {
      canonicalPath: SEAM_LARGE_PATH,
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(first.value?.length).toBeGreaterThan(0)
    await reader.cancel()
    const line = await harness.waitForDaemonLine('SEAM_STREAM_CANCELLED', 8000)
    expect(line).toContain('SEAM_STREAM_CANCELLED')
  })

  it('stays usable after cancellation', async () => {
    const response = await tunnelFetch('/api/daemon/computer/verify', {
      computerId: harness.computerId,
      instanceId: harness.instanceId,
    })
    expect(response.status).toBe(200)
  })

  it('streams 256MiB with sha256 match, content-length, and bounded daemon RSS', async () => {
    const baselineRss = daemonRssBytes(harness.daemonPid)
    let maxRss = baselineRss ?? 0
    const sampler = setInterval(() => {
      const rss = daemonRssBytes(harness.daemonPid)
      if (rss !== null) maxRss = Math.max(maxRss, rss)
    }, 20)
    const response = await tunnelFetch('/api/daemon/workfile/read', {
      canonicalPath: SEAM_LARGE_PATH,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe(String(LARGE_BYTES))
    const hash = createHash('sha256')
    let received = 0
    const reader = response.body!.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        hash.update(value)
        received += value.length
      }
    } finally {
      clearInterval(sampler)
    }
    expect(received).toBe(LARGE_BYTES)
    expect(hash.digest('hex')).toBe(seamLargeDigest(LARGE_BYTES))
    if (baselineRss !== null) {
      console.log(
        `[tunnel-client] daemon RSS baseline=${(baselineRss / 1048576).toFixed(1)}MiB max=${(maxRss / 1048576).toFixed(1)}MiB`,
      )
      expect(maxRss).toBeLessThan(baselineRss + RSS_BOUND_BYTES)
    }
  }, 120000)

  it('slow consumer: small RPC latency stays bounded while a large stream is backpressured', async () => {
    const response = await tunnelFetch('/api/daemon/workfile/read', {
      canonicalPath: SEAM_LARGE_PATH,
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    // 只读一小段后停止读取，让大流的 h2 窗口耗尽形成背压。
    const first = await reader.read()
    expect(first.done).toBe(false)
    expect(first.value?.length).toBeGreaterThan(0)
    await new Promise((resolve) => setTimeout(resolve, 50))

    const started = Date.now()
    const small = await tunnelFetch('/api/daemon/computer/verify', {
      computerId: harness.computerId,
      instanceId: harness.instanceId,
    })
    const latencyMs = Date.now() - started
    expect(small.status).toBe(200)
    expect(await small.json()).toEqual({ success: true })
    // 有界：大流在途/背压下小请求仍应在数秒内返回，不随文件大小线性增长。
    console.log(`[tunnel-client] slow-consumer small RPC latency=${latencyMs}ms`)
    expect(latencyMs).toBeLessThan(3000)

    await reader.cancel().catch(() => {})
    const cancelled = await harness.waitForDaemonLine('SEAM_STREAM_CANCELLED', 8000)
    expect(cancelled).toContain('SEAM_STREAM_CANCELLED')
  }, 60000)
})
