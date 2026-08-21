import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'
import { bunIntegrationTestFiles, nodeCompatTestFiles } from './vitest.test-files.ts'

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
    name: 'unit',
    include: ['tests/**/*.test.ts'],
    exclude: [...configDefaults.exclude, ...bunIntegrationTestFiles, ...nodeCompatTestFiles],
    setupFiles: ['tests/setup.ts'],
  },
})
