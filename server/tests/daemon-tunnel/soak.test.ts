import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DAEMON_TUNNEL_AUTHORITY } from '../../src/daemon-tunnel.js'
import { SEAM_LARGE_PATH, SEAM_SESSION_ID } from '../fixtures/daemon-seam/payload.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

/**
 * 隧道烟测 soak（默认跳过；SOAK_TUNNEL=1 时运行）。
 *
 * 短烟测（约 10 分钟）是 PR3 合并门禁；原 4h 阈值（≥10 万次、重连 ≥20 次、末小时 RSS<5%）
 * 移到后续独立任务，复用同一脚本与采集方式：
 *   SOAK_TUNNEL=1 SOAK_DURATION_MS=14400000 npx vitest run tests/daemon-tunnel/soak.test.ts
 */
const DURATION_MS = Number(process.env.SOAK_DURATION_MS ?? 10 * 60_000)
const LARGE_BYTES = 256 * 1024 * 1024
const RSS_BOUND_BYTES = 200 * 1024 * 1024
const SAMPLE_INTERVAL_MS = 30_000
const RECONNECT_AT_MS = [Math.floor(DURATION_MS / 3), Math.floor((DURATION_MS * 2) / 3)]
const here = dirname(fileURLToPath(import.meta.url))
const soakFixture = join(here, '..', 'fixtures', 'daemon-seam', 'daemon-tunnel-soak-main.ts')

let harness: DaemonSeamHarness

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

describe.skipIf(process.env.SOAK_TUNNEL !== '1')('tunnel smoke soak', () => {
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
    'mixed load with reconnects stays bounded and error-free',
    async () => {
      const startedAt = Date.now()
      const baselineDaemonRss = daemonRssBytes(harness.daemonPid)
      const baselineServerRss = process.memoryUsage().rss
      const samples: Array<Record<string, unknown>> = [
        {
          tMs: 0,
          serverRssBytes: baselineServerRss,
          daemonRssBytes: baselineDaemonRss,
          handles: (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles()
            .length,
          inflight: harness.registry.inflightStats(harness.computerId),
        },
      ]
      let requests = 0
      let smallOk = 0
      let errors = 0
      let sseOk = 0
      let binaryOk = 0
      let largeCancels = 0
      let cancelMaxMs = 0
      let reconnects = 0
      const recoveryMs: number[] = []
      let nextReconnect = 0
      let nextSample = startedAt + SAMPLE_INTERVAL_MS
      let iteration = 0

      const cancelledCount = () =>
        harness.daemonLines.filter((line) => line.startsWith('SEAM_STREAM_CANCELLED')).length

      while (Date.now() - startedAt < DURATION_MS) {
        iteration++
        const now = Date.now()
        if (now >= nextSample) {
          nextSample = now + SAMPLE_INTERVAL_MS
          samples.push({
            tMs: now - startedAt,
            serverRssBytes: process.memoryUsage().rss,
            daemonRssBytes: daemonRssBytes(harness.daemonPid),
            handles: (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles()
              .length,
            inflight: harness.registry.inflightStats(harness.computerId),
          })
        }
        if (
          nextReconnect < RECONNECT_AT_MS.length &&
          now - startedAt >= RECONNECT_AT_MS[nextReconnect]!
        ) {
          nextReconnect++
          const disconnectAt = Date.now()
          harness.registry.disconnect(harness.computerId)
          await harness.waitForReachable(15000)
          recoveryMs.push(Date.now() - disconnectAt)
          reconnects++
        }

        // 小一元请求：主负载。
        requests++
        try {
          const response = await fetchTunnel('/api/daemon/computer/verify', {
            computerId: harness.computerId,
            instanceId: harness.instanceId,
          })
          if (response.ok && ((await response.json()) as { success?: boolean }).success === true)
            smallOk++
          else errors++
        } catch {
          errors++
        }

        if (iteration % 10 === 0) {
          try {
            const response = await fetchTunnel('/api/daemon/session/messagesStream', {
              sessionId: SEAM_SESSION_ID,
              afterSeq: 0,
            })
            if (response.ok && response.body) {
              const reader = response.body.getReader()
              await reader.read()
              await reader.cancel().catch(() => {})
              sseOk++
            } else errors++
          } catch {
            errors++
          }
        }

        if (iteration % 20 === 0) {
          try {
            const response = await fetchTunnel('/api/daemon/workfile/read', {
              canonicalPath: '/seam/file.bin',
            })
            if (response.ok) {
              await response.arrayBuffer()
              binaryOk++
            } else errors++
          } catch {
            errors++
          }
        }

        if (iteration % 30 === 0) {
          try {
            const before = cancelledCount()
            const response = await fetchTunnel('/api/daemon/workfile/read', {
              canonicalPath: SEAM_LARGE_PATH,
            })
            if (response.ok && response.body) {
              const reader = response.body.getReader()
              await reader.read()
              const cancelAt = Date.now()
              await reader.cancel().catch(() => {})
              const deadline = Date.now() + 6000
              while (cancelledCount() === before && Date.now() < deadline) await sleep(20)
              const elapsed = Date.now() - cancelAt
              if (cancelledCount() > before) {
                largeCancels++
                cancelMaxMs = Math.max(cancelMaxMs, elapsed)
              } else errors++
            } else errors++
          } catch {
            errors++
          }
        }

        await sleep(20)
      }

      const daemonEndRss = daemonRssBytes(harness.daemonPid)
      samples.push({
        tMs: Date.now() - startedAt,
        serverRssBytes: process.memoryUsage().rss,
        daemonRssBytes: daemonEndRss,
        handles: (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles()
          .length,
        inflight: harness.registry.inflightStats(harness.computerId),
      })
      const protocolErrors = harness.daemonLines.filter((line) =>
        /Protocol error|ERR_HTTP2|GOAWAY/i.test(line),
      ).length
      const connectErrors = harness.daemonLines.filter((line) =>
        line.startsWith('SEAM_CONNECT_ERROR'),
      ).length
      const report = {
        durationMs: Date.now() - startedAt,
        requests,
        smallOk,
        sseOk,
        binaryOk,
        largeCancels,
        errors,
        protocolErrors,
        connectErrors,
        reconnects,
        recoveryMs,
        cancelMaxMs,
        rss: {
          serverBaselineBytes: baselineServerRss,
          serverEndBytes: process.memoryUsage().rss,
          daemonBaselineBytes: baselineDaemonRss,
          daemonEndBytes: daemonEndRss,
        },
        samples,
      }
      console.log(`[soak] ${JSON.stringify(report, null, 2)}`)

      expect(errors).toBe(0)
      expect(protocolErrors).toBe(0)
      expect(connectErrors).toBe(0)
      expect(reconnects).toBeGreaterThanOrEqual(2)
      expect(recoveryMs).toHaveLength(reconnects)
      expect(cancelMaxMs).toBeLessThanOrEqual(5000)
      expect(largeCancels).toBeGreaterThan(0)
      if (baselineDaemonRss !== null && daemonEndRss !== null) {
        expect(daemonEndRss - baselineDaemonRss).toBeLessThan(RSS_BOUND_BYTES)
      }
      expect(process.memoryUsage().rss - baselineServerRss).toBeLessThan(RSS_BOUND_BYTES)
    },
    DURATION_MS + 120_000,
  )
})
