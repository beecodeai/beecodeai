import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const metricsDir = process.env.BEECODEAI_TEST_METRICS_DIR

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // 每条 business 用例都建独立 PG 库、跑全量迁移并起真实 HTTP；实测 8 路以上
    // PG/IO 先饱和（16 路钩子 p50 9.1s、吞吐低于 8 路），且每 worker 最多 7 条连接
    // 会顶到共享 PG 的 max_connections=100。上限 8 让钩子 p50 回到约 2.8s。
    maxWorkers: Math.min(8, availableParallelism()),
    // 钩子覆盖建库+迁移+起服务，8 路实测 p95 约 5.2s；留出宿主负载波动的余量。
    hookTimeout: 30_000,
    testTimeout: 30_000,
    ...(metricsDir
      ? { reporters: ['default', ['json', { outputFile: resolve(metricsDir, 'unit.json') }]] }
      : {}),
  },
})
