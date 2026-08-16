import { defineConfig } from 'vitest/config'
import { nodeCompatTestFiles } from './vitest.test-files.ts'

export default defineConfig({
  test: {
    name: 'node-compat',
    include: nodeCompatTestFiles,
    globalSetup: ['tests/global-setup.ts'],
    setupFiles: ['tests/setup.ts'],
  },
})
