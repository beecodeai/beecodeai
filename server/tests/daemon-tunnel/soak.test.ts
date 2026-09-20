import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DAEMON_TUNNEL_AUTHORITY } from '../../src/daemon-tunnel.js'
import { SEAM_LARGE_PATH, SEAM_SESSION_ID } from '../fixtures/daemon-seam/payload.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

/**
 * 隧道 soak（默认跳过；SOAK_TUNNEL=1 时运行）。
 *
 * 短烟测（约 10 分钟）是 PR3 合并门禁；4h 长跑复用同一脚本与采集方式：
 *   SOAK_TUNNEL=1 SOAK_DURATION_MS=14400000 \
 *     SOAK_SAMPLES_PATH=/path/samples.ndjson SOAK_REPORT_PATH=/path/report.json \
 *     npx vitest run tests/daemon-tunnel/soak.test.ts
 *
 * 阈值（提案 v21 §8 #12，可证伪）：
 *   - 连续 ≥4h；混合请求 ≥10 万次（大/小/SSE）；
 *   - 周期断连重连 ≥20 次且 100% 恢复；
 *   - server：末小时 RSS 相对预热基线增长 <5%；
 *   - daemon：末小时 RSS 相对前一小时增长 <5%（避开 Bun 运行时预热漂移，见任务 43539；
 *     这是 1 小时增量判据，检出下限约 4.9 MB/h）；
 *   - 协议错误 / 未恢复 GOAWAY = 0；取消 ≤5s 释放；
 *   - 每 30s 采样 RSS/句柄/在途流。
 *
 * RSS 口径：server 基线取「预热窗口结束后 5 个采样点」的均值，daemon 基线取「前一小时」
 * 采样均值；末小时取最后 1 小时采样均值，增长 = 末小时均值 / 基线均值 - 1。预热窗口 =
 * min(1h, duration/4)，用于剔除 JIT/缓冲预热造成的冷启动抬升；冷启动（t=0）对比也一并
 * 写进报告供复核。
 */
const DURATION_MS = Number(process.env.SOAK_DURATION_MS ?? 10 * 60_000)
const LARGE_BYTES = 256 * 1024 * 1024
const RSS_BOUND_BYTES = 200 * 1024 * 1024
const SAMPLE_INTERVAL_MS = 30_000
const LAST_HOUR_MS = 3_600_000
const RSS_GROWTH_LIMIT = 0.05
const IS_LONG_SOAK = DURATION_MS >= 4 * 3_600_000
const REQUIRED_REQUESTS = IS_LONG_SOAK ? 100_000 : 0
const REQUIRED_RECONNECTS = IS_LONG_SOAK ? 20 : 2
// 4h 每 ~10min 断连一次（24 次，留余量）；短烟测保持 2 次。
const RECONNECT_COUNT = Math.max(2, Math.floor(DURATION_MS / 600_000))
const RECONNECT_AT_MS = Array.from({ length: RECONNECT_COUNT }, (_, index) =>
  Math.floor((DURATION_MS * (index + 1)) / (RECONNECT_COUNT + 1)),
)
// 预热窗口：4h 取前 1h，短跑取 1/4。
const WARMUP_MS = Math.min(LAST_HOUR_MS, Math.floor(DURATION_MS / 4))
const samplesPath = process.env.SOAK_SAMPLES_PATH
const reportPath = process.env.SOAK_REPORT_PATH
const here = dirname(fileURLToPath(import.meta.url))
const soakFixture = join(here, '..', 'fixtures', 'daemon-seam', 'daemon-tunnel-soak-main.ts')

interface SoakSample {
  tMs: number
  serverRssBytes: number
  daemonRssBytes: number | null
  handles: number
  inflight: { inflightRpc: number; queuedRpc: number; subscriptions: number }
}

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

function average(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => typeof value === 'number')
  if (present.length === 0) return null
  return present.reduce((total, value) => total + value, 0) / present.length
}

function maximum(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => typeof value === 'number')
  if (present.length === 0) return null
  return Math.max(...present)
}

function growthRatio(baseline: number | null, value: number | null): number | null {
  if (baseline === null || baseline === 0 || value === null) return null
  return value / baseline - 1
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
      if (samplesPath) {
        mkdirSync(dirname(samplesPath), { recursive: true })
        writeFileSync(samplesPath, '')
      }
      const startedAt = Date.now()
      const startedAtIso = new Date(startedAt).toISOString()
      const baselineDaemonRss = daemonRssBytes(harness.daemonPid)
      const baselineServerRss = process.memoryUsage().rss
      const samples: SoakSample[] = []
      const recordSample = (sample: SoakSample) => {
        samples.push(sample)
        if (samplesPath) appendFileSync(samplesPath, `${JSON.stringify(sample)}\n`)
      }
      recordSample({
        tMs: 0,
        serverRssBytes: baselineServerRss,
        daemonRssBytes: baselineDaemonRss,
        handles: (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles()
          .length,
        inflight: harness.registry.inflightStats(harness.computerId),
      })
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
          recordSample({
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

      const endedAt = Date.now()
      const endedAtIso = new Date(endedAt).toISOString()
      const durationMs = endedAt - startedAt
      const daemonEndRss = daemonRssBytes(harness.daemonPid)
      recordSample({
        tMs: durationMs,
        serverRssBytes: process.memoryUsage().rss,
        daemonRssBytes: daemonEndRss,
        handles: (process as unknown as { _getActiveHandles(): unknown[] })._getActiveHandles()
          .length,
        inflight: harness.registry.inflightStats(harness.computerId),
      })

      // 硬协议错误（h2 栈故障）与「已恢复的 GOAWAY」分开计数：后者是合法重连触发，
      // 只要全部恢复就不算失败；未恢复的 GOAWAY 会表现为 waitForReachable 超时（测试失败）
      // 或后续请求 errors++。
      const protocolErrors = harness.daemonLines.filter((line) =>
        /Protocol error|ERR_HTTP2/i.test(line),
      ).length
      const goawayEvents = harness.daemonLines.filter((line) =>
        /GOAWAY|h2 goaway/i.test(line),
      ).length
      const connectErrors = harness.daemonLines.filter((line) =>
        line.startsWith('SEAM_CONNECT_ERROR'),
      ).length

      // RSS 口径：预热结束后 5 分钟均值作基线；末小时（4h 即 t>=3h）采样均值作读数。
      const lastHourSamples = samples.filter(
        (sample) => sample.tMs >= Math.max(WARMUP_MS, durationMs - LAST_HOUR_MS),
      )
      const prevHourSamples = samples.filter(
        (sample) =>
          sample.tMs >= Math.max(WARMUP_MS, durationMs - 2 * LAST_HOUR_MS) &&
          sample.tMs < Math.max(WARMUP_MS, durationMs - LAST_HOUR_MS),
      )
      const warmupSamples = samples.filter(
        (sample) => sample.tMs >= WARMUP_MS && sample.tMs < WARMUP_MS + 5 * SAMPLE_INTERVAL_MS,
      )
      const warmupBaseline = warmupSamples.length > 0 ? warmupSamples : samples.slice(-1)
      const coldBaseline = samples[0]
      const rss = {
        measurement: {
          warmupMs: WARMUP_MS,
          baselineWindow: '预热结束后 5 个采样点均值',
          prevHourWindow: 't in [max(warmup, duration - 2h), max(warmup, duration - 1h))',
          lastHourWindow: `t >= max(warmup, duration - ${LAST_HOUR_MS})`,
          growthLimit: RSS_GROWTH_LIMIT,
        },
        server: {
          coldBaselineBytes: coldBaseline?.serverRssBytes ?? null,
          warmupBaselineBytes: average(warmupBaseline.map((sample) => sample.serverRssBytes)),
          lastHourAvgBytes: average(lastHourSamples.map((sample) => sample.serverRssBytes)),
          lastHourMaxBytes: maximum(lastHourSamples.map((sample) => sample.serverRssBytes)),
          endBytes: process.memoryUsage().rss,
        },
        daemon: {
          coldBaselineBytes: coldBaseline?.daemonRssBytes ?? null,
          warmupBaselineBytes: average(warmupBaseline.map((sample) => sample.daemonRssBytes)),
          prevHourBaselineBytes: average(prevHourSamples.map((sample) => sample.daemonRssBytes)),
          lastHourAvgBytes: average(lastHourSamples.map((sample) => sample.daemonRssBytes)),
          lastHourMaxBytes: maximum(lastHourSamples.map((sample) => sample.daemonRssBytes)),
          endBytes: daemonEndRss,
        },
      }
      const rssGrowth = {
        serverLastHourAvgVsWarmup: growthRatio(
          rss.server.warmupBaselineBytes,
          rss.server.lastHourAvgBytes,
        ),
        serverLastHourAvgVsCold: growthRatio(
          rss.server.coldBaselineBytes,
          rss.server.lastHourAvgBytes,
        ),
        daemonLastHourAvgVsPrevHour: growthRatio(
          rss.daemon.prevHourBaselineBytes,
          rss.daemon.lastHourAvgBytes,
        ),
        daemonLastHourAvgVsWarmup: growthRatio(
          rss.daemon.warmupBaselineBytes,
          rss.daemon.lastHourAvgBytes,
        ),
        daemonLastHourAvgVsCold: growthRatio(
          rss.daemon.coldBaselineBytes,
          rss.daemon.lastHourAvgBytes,
        ),
      }
      const report = {
        startedAtIso,
        endedAtIso,
        durationMs,
        config: {
          requiredRequests: REQUIRED_REQUESTS,
          requiredReconnects: REQUIRED_RECONNECTS,
          scheduledReconnects: RECONNECT_COUNT,
          sampleIntervalMs: SAMPLE_INTERVAL_MS,
          largeBytes: LARGE_BYTES,
        },
        requests,
        smallOk,
        sseOk,
        binaryOk,
        largeCancels,
        errors,
        protocolErrors,
        goawayEvents,
        connectErrors,
        reconnects,
        recoveryMs,
        cancelMaxMs,
        rss,
        rssGrowth,
        samples,
      }
      console.log(`[soak] ${JSON.stringify(report, null, 2)}`)
      if (reportPath) {
        mkdirSync(dirname(reportPath), { recursive: true })
        writeFileSync(reportPath, JSON.stringify(report, null, 2))
      }

      expect(errors).toBe(0)
      expect(protocolErrors).toBe(0)
      expect(connectErrors).toBe(0)
      expect(reconnects).toBeGreaterThanOrEqual(REQUIRED_RECONNECTS)
      if (REQUIRED_REQUESTS > 0) expect(requests).toBeGreaterThanOrEqual(REQUIRED_REQUESTS)
      expect(recoveryMs).toHaveLength(reconnects)
      expect(cancelMaxMs).toBeLessThanOrEqual(5000)
      expect(largeCancels).toBeGreaterThan(0)
      if (IS_LONG_SOAK) {
        if (rssGrowth.serverLastHourAvgVsWarmup !== null)
          expect(rssGrowth.serverLastHourAvgVsWarmup).toBeLessThan(RSS_GROWTH_LIMIT)
        // daemon：1 小时增量判据（避开 Bun 预热漂移）；缺样本/窗口即失败，不用 null 跳过。
        expect(rssGrowth.daemonLastHourAvgVsPrevHour).not.toBeNull()
        expect(rssGrowth.daemonLastHourAvgVsPrevHour!).toBeLessThan(RSS_GROWTH_LIMIT)
      } else {
        if (baselineDaemonRss !== null && daemonEndRss !== null)
          expect(daemonEndRss - baselineDaemonRss).toBeLessThan(RSS_BOUND_BYTES)
        expect(process.memoryUsage().rss - baselineServerRss).toBeLessThan(RSS_BOUND_BYTES)
      }
    },
    DURATION_MS + 120_000,
  )
})
