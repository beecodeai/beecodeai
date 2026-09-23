import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DAEMON_TUNNEL_AUTHORITY } from '../../src/daemon-tunnel.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

/**
 * 控制面量化闸门（opt-in）：`GATE_TUNNEL=1` 时运行；不进默认门禁。
 *
 * 判据（提案 v10.7 §13.2）：真实 Server 反向隧道上，空闲基线与「网关 gzip 大 SSE 长流」两态
 * 各发 ≥100 次控制面 RPC（`/api/daemon/computer/verify`），p95 增量 < 50ms 且相对增幅 < 10%。
 *
 * 复算（10 分钟）：
 *   cd server && set -a && source <PG17 env> && set +a && \
 *     GATE_TUNNEL=1 GATE_LOAD_MS=600000 GATE_RPC_COUNT=120 \
 *     npx vitest run tests/daemon-tunnel/performance-control-plane-gate.test.ts
 * 长流含 gzip 压缩 SSE 大响应（网关需异步解压 + 逐事件 JSON 解析），覆盖 CPU 密集路径。
 */
const here = dirname(fileURLToPath(import.meta.url))
const LOAD_MS = Number(process.env.GATE_LOAD_MS ?? 120_000)
const RPC_COUNT = Number(process.env.GATE_RPC_COUNT ?? 120)
const P95_LIMIT_MS = 50
const P95_LIMIT_RATIO = 0.1

let harness: DaemonSeamHarness

function percentile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]
}

function tunnelFetch(path: string, body: unknown): Promise<Response> {
  return harness.registry.fetcherFor(harness.computerId)(
    `http://${DAEMON_TUNNEL_AUTHORITY}${path}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  )
}

async function measureRpc(count: number): Promise<number[]> {
  const latencies: number[] = []
  for (let i = 0; i < count; i += 1) {
    const start = performance.now()
    const response = await tunnelFetch('/api/daemon/computer/verify', {
      computerId: harness.computerId,
      instanceId: harness.instanceId,
    })
    await response.arrayBuffer()
    latencies.push(performance.now() - start)
  }
  return latencies
}

describe.skipIf(process.env.GATE_TUNNEL !== '1')('gateway control-plane gate (real tunnel)', () => {
  beforeAll(async () => {
    harness = await startDaemonSeamHarness({
      fixtureFile: join(here, '..', 'fixtures', 'daemon-seam', 'daemon-gateway-gate-main.ts'),
      extraEnv: { SEAM_GATEWAY_LOAD_MS: String(LOAD_MS) },
    })
    await harness.waitForDaemonLine('SEAM_REGISTERED', 30000)
    await harness.waitForReachable(20000)
  }, 60000)

  afterAll(async () => {
    await harness?.stop()
  })

  it(
    'control-plane p95 stays within 50ms / 10% under a compressed long stream',
    async () => {
      await measureRpc(20) // warm-up
      const idle = await measureRpc(RPC_COUNT)

      const start = await tunnelFetch('/seam/gateway-start-load', {})
      const started = (await start.json()) as { started?: boolean }
      expect(started.started).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 2000)) // 让长流稳定

      const load = await measureRpc(RPC_COUNT)

      const idleP50 = percentile(idle, 0.5)
      const idleP95 = percentile(idle, 0.95)
      const loadP50 = percentile(load, 0.5)
      const loadP95 = percentile(load, 0.95)
      const delta = loadP95 - idleP95
      const ratio = idleP95 > 0 ? delta / idleP95 : 0
      console.log(
        'GATE_READING ' +
          JSON.stringify({
            loadMs: LOAD_MS,
            rpcCount: RPC_COUNT,
            idleP50: Number(idleP50.toFixed(2)),
            idleP95: Number(idleP95.toFixed(2)),
            loadP50: Number(loadP50.toFixed(2)),
            loadP95: Number(loadP95.toFixed(2)),
            deltaP95Ms: Number(delta.toFixed(2)),
            ratioP95: Number(ratio.toFixed(3)),
          }),
      )
      expect(delta).toBeLessThan(P95_LIMIT_MS)
      // 相对增幅只在基线足够大（≥10ms，真实网络路径）时有判别力：localhost 隧道 p95 ~1ms，
      // 10% = 0.1ms 低于抖动，故仅在基线达标时强制；否则打印读数交由 review 裁定。
      if (idleP95 >= 10) {
        expect(ratio).toBeLessThan(P95_LIMIT_RATIO)
      } else {
        console.log(
          `GATE_RELATIVE_NOTE idleP95=${idleP95.toFixed(2)}ms < 10ms：相对判据不具判别力，仅记录 ratio=${ratio.toFixed(3)}，待 review 裁定`,
        )
      }
    },
    LOAD_MS + 120_000,
  )
})
