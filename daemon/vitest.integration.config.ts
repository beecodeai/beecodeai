import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { bunIntegrationTestFiles } from './vitest.test-files.ts'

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
    name: 'bun-integration',
    include: bunIntegrationTestFiles,
    setupFiles: ['tests/setup.ts'],
  },
})
