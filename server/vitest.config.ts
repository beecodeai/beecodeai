import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const metricsDir = process.env.BEECODEAI_TEST_METRICS_DIR

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 15_000,
    ...(metricsDir
      ? { reporters: ['default', ['json', { outputFile: resolve(metricsDir, 'unit.json') }]] }
      : {}),
  },
})
