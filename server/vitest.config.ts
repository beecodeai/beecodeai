import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const metricsDir = process.env.BEECODEAI_TEST_METRICS_DIR
const zodCompat = fileURLToPath(new URL('./tests/support/zod-bun-vitest.ts', import.meta.url))

export default defineConfig({
  plugins: [
    {
      name: 'zod-bun-vitest-compat',
      enforce: 'pre',
      resolveId(id) {
        return id === 'zod' ? zodCompat : null
      },
    },
  ],
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['./tests/support/default-task-timezone.ts'],
    // 共享 PG 的连接预算：每个 worker 最多 pool 5 + 直连 1 + 建库/删库 1。
    // 上限 8 = 56 条，低于 max_connections=100，给其他任务留余量。
    maxWorkers: Math.min(8, availableParallelism()),
    // 钩子覆盖建库+迁移+起 HTTP；4 CPU 下 8 路 p50 约 0.4s，但共享宿主偶发停顿时
    // 实测可到 16-18s（PG CPU 仍空闲，是宿主 CPU 争用），30s 只兜停顿。
    hookTimeout: 30_000,
    // 用例同理：正常 p50 约 2s，30s 只兜宿主停顿。
    testTimeout: 30_000,
    ...(metricsDir
      ? { reporters: ['default', ['json', { outputFile: resolve(metricsDir, 'unit.json') }]] }
      : {}),
  },
})
