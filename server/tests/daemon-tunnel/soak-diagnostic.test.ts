import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DAEMON_TUNNEL_AUTHORITY } from '../../src/daemon-tunnel.js'
import { SEAM_LARGE_PATH, SEAM_SESSION_ID } from '../fixtures/daemon-seam/payload.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

/**
 * 归因诊断（默认跳过；SOAK_DIAGNOSTIC=1 时运行）。仅用于 4h soak 后定位
 * server(测试进程) RSS 增长是 V8 堆/GC、native 还是某条请求路径。
 *
 *   SOAK_DIAGNOSTIC=1 DIAG_DURATION_MS=300000 DIAG_LARGE=0 \
 *     DIAG_REPORT_PATH=/tmp/diag-small.json npx vitest run tests/daemon-tunnel/soak-diagnostic.test.ts
 *
 * 强制 GC：NODE_OPTIONS=--expose-gc（仅在报告里对比 beforeGc/afterGc）。
 */
const DURATION_MS = Number(process.env.DIAG_DURATION_MS ?? 300_000)
const SAMPLE_MS = Number(process.env.DIAG_SAMPLE_MS ?? 10_000)
const INCLUDE_LARGE = process.env.DIAG_LARGE !== '0'
const INCLUDE_SSE = process.env.DIAG_SSE !== '0'
const INCLUDE_BINARY = process.env.DIAG_BINARY !== '0'
const GC_BEFORE_SAMPLE = process.env.DIAG_GC_BEFORE_SAMPLE === '1'
const LARGE_BYTES = 256 * 1024 * 1024
const OUT = process.env.DIAG_REPORT_PATH
const here = dirname(fileURLToPath(import.meta.url))
const soakFixture = join(here, '..', 'fixtures', 'daemon-seam', 'daemon-tunnel-soak-main.ts')

interface StreamLike {
  once(event: string, listener: () => void): void
}
interface SessionLike {
  request(...args: unknown[]): StreamLike
  closed: boolean
  destroyed: boolean
}

let harness: DaemonSeamHarness
let sessionRef: SessionLike | undefined
let activeStreams = 0
let totalStreams = 0
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const tunnelUrl = (path: string) => `http://${DAEMON_TUNNEL_AUTHORITY}${path}`

function fetchTunnel(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return harness.registry.fetcherFor(harness.computerId)(tunnelUrl(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  })
}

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

interface MemSample {
  tMs: number
  rss: number
  heapUsed: number
  heapTotal: number
  external: number
  arrayBuffers: number
  daemonRss: number | null
  handles: number
  activeStreams: number
  totalStreams: number
  sessionClosed: boolean | null
  sessionDestroyed: boolean | null
  resourceCounts: Record<string, number>
}

function memSample(tMs: number): MemSample {
  const memory = process.memoryUsage()
  const resources =
    (
      process as unknown as { getActiveResourcesInfo?: () => string[] }
    ).getActiveResourcesInfo?.() ?? []
  const resourceCounts: Record<string, number> = {}
  for (const resource of resources) resourceCounts[resource] = (resourceCounts[resource] ?? 0) + 1
  return {
    tMs,
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    heapTotal: memory.heapTotal,
    external: memory.external,
    arrayBuffers: memory.arrayBuffers,
    daemonRss: daemonRssBytes(harness.daemonPid),
    handles: (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles().length,
    activeStreams,
    totalStreams,
    sessionClosed: sessionRef?.closed ?? null,
    sessionDestroyed: sessionRef?.destroyed ?? null,
    resourceCounts,
  }
}

function patchSessionForStreamCounts(): void {
  const entries = (
    harness.registry as unknown as {
      entries: Map<number, { session?: SessionLike }>
    }
  ).entries
  const session = entries.get(harness.computerId)?.session
  if (!session) return
  sessionRef = session
  const originalRequest = session.request.bind(session)
  session.request = (...args: unknown[]) => {
    totalStreams += 1
    activeStreams += 1
    const stream = originalRequest(...args)
    stream.once('close', () => {
      activeStreams -= 1
    })
    return stream
  }
}

describe.skipIf(process.env.SOAK_DIAGNOSTIC !== '1')('soak diagnostic', () => {
  beforeAll(async () => {
    harness = await startDaemonSeamHarness({
      fixtureFile: soakFixture,
      extraEnv: { SEAM_LARGE_BYTES: String(LARGE_BYTES) },
    })
    await harness.waitForDaemonLine('SEAM_REGISTERED', 30000)
    await harness.waitForReachable(20000)
  }, 60000)

  afterAll(async () => {
    await harness?.stop()
  })

  it(
    'records memory breakdown under load',
    async () => {
      if (OUT) {
        mkdirSync(dirname(OUT), { recursive: true })
        writeFileSync(OUT, '')
      }
      patchSessionForStreamCounts()
      const samples: MemSample[] = []
      const record = (tMs: number) => {
        const gcBeforeSample = (globalThis as { gc?: () => void }).gc
        if (GC_BEFORE_SAMPLE && typeof gcBeforeSample === 'function') gcBeforeSample()
        const sample = memSample(tMs)
        samples.push(sample)
        if (OUT) appendFileSync(OUT, `${JSON.stringify(sample)}\n`)
      }
      const startedAt = Date.now()
      let nextSample = startedAt
      record(0)
      let iteration = 0
      let requests = 0
      let errors = 0
      let largeCancels = 0
      const cancelledCount = () =>
        harness.daemonLines.filter((line) => line.startsWith('SEAM_STREAM_CANCELLED')).length

      while (Date.now() - startedAt < DURATION_MS) {
        iteration++
        const now = Date.now()
        if (now >= nextSample) {
          nextSample = now + SAMPLE_MS
          record(now - startedAt)
        }
        requests++
        try {
          const response = await fetchTunnel('/api/daemon/computer/verify', {
            computerId: harness.computerId,
            instanceId: harness.instanceId,
          })
          if (!response.ok) errors++
          else await response.json()
        } catch {
          errors++
        }
        if (INCLUDE_SSE && iteration % 10 === 0) {
          try {
            const response = await fetchTunnel('/api/daemon/session/messagesStream', {
              sessionId: SEAM_SESSION_ID,
              afterSeq: 0,
            })
            if (response.ok && response.body) {
              const reader = response.body.getReader()
              await reader.read()
              await reader.cancel().catch(() => {})
            } else errors++
          } catch {
            errors++
          }
        }
        if (INCLUDE_BINARY && iteration % 20 === 0) {
          try {
            const response = await fetchTunnel('/api/daemon/workfile/read', {
              canonicalPath: '/seam/file.bin',
            })
            if (response.ok) await response.arrayBuffer()
            else errors++
          } catch {
            errors++
          }
        }
        if (INCLUDE_LARGE && iteration % 30 === 0) {
          try {
            const before = cancelledCount()
            const response = await fetchTunnel('/api/daemon/workfile/read', {
              canonicalPath: SEAM_LARGE_PATH,
            })
            if (response.ok && response.body) {
              const reader = response.body.getReader()
              await reader.read()
              await reader.cancel().catch(() => {})
              const deadline = Date.now() + 6000
              while (cancelledCount() === before && Date.now() < deadline) await sleep(20)
              if (cancelledCount() > before) largeCancels++
              else errors++
            } else errors++
          } catch {
            errors++
          }
        }
        await sleep(20)
      }
      record(Date.now() - startedAt)
      const gc = (globalThis as { gc?: () => void }).gc
      const beforeGc = memSample(samples[samples.length - 1]!.tMs)
      if (typeof gc === 'function') {
        gc()
        await sleep(300)
        gc()
        await sleep(300)
      }
      const afterGc = memSample(samples[samples.length - 1]!.tMs)
      const report = {
        mode: { INCLUDE_LARGE, INCLUDE_SSE, INCLUDE_BINARY, DURATION_MS, SAMPLE_MS },
        gcAvailable: typeof gc === 'function',
        requests,
        errors,
        largeCancels,
        samples,
        beforeGc,
        afterGc,
      }
      console.log(`[soak-diag] ${JSON.stringify(report, null, 2)}`)
      if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 2))
      expect(errors).toBe(0)
    },
    DURATION_MS + 120_000,
  )
})
