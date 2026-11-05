import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

const metricsDir = process.env.BEECODEAI_TEST_METRICS_DIR

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  define: {
    __BEECODEAI_BUILD_ID__: 'undefined',
    __BEECODEAI_APP_ENV__: JSON.stringify(process.env.BEECODEAI_APP_ENV || 'prod'),
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    exclude: ['tests/e2e/**', 'tmp/**', 'node_modules/**', '.claude/**'],
    include: ['tests/unit/**/*.test.ts', 'tests/unit/**/*.test.tsx'],
    ...(metricsDir
      ? {
          reporters: ['default', ['json', { outputFile: path.resolve(metricsDir, 'unit.json') }]],
        }
      : {}),
  },
})
