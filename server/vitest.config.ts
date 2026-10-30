import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const metricsDir = process.env.BEECODEAI_TEST_METRICS_DIR

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // 共享 PG 的连接预算：每个 worker 最多 pool 5 + 直连 1 + 建库/删库 1。
    // 上限 8 = 56 条，低于 max_connections=100，给其他任务留余量。
    maxWorkers: Math.min(8, availableParallelism()),
    // 钩子覆盖建库+迁移+起 HTTP；4 CPU 下 8 路 p50 约 0.4s，15s 只兜宿主停顿。
    hookTimeout: 15_000,
    // 4 CPU 下用例 p99 约 6-15s（共享宿主偶发停顿）；30s 只兜停顿，正常用例 p50 约 2s。
    testTimeout: 30_000,
    ...(metricsDir
      ? { reporters: ['default', ['json', { outputFile: resolve(metricsDir, 'unit.json') }]] }
      : {}),
  },
})
