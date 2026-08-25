import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { bunIntegrationTestFiles } from './vitest.test-files.ts'

const zodCompat = fileURLToPath(new URL('./tests/support/zod-bun-vitest.ts', import.meta.url))

export default defineConfig({
  plugins: [
    {
      name: 'markdown-text-assets',
      enforce: 'pre',
      resolveId(id, importer) {
        if (!id.endsWith('.md') || !importer) return null
        return resolve(dirname(importer), id)
      },
      load(id) {
        if (!id.endsWith('.md')) return null
        return `export default ${JSON.stringify(readFileSync(id, 'utf8'))}`
      },
    },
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
