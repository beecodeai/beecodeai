import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import { nodeCompatTestFiles } from './vitest.test-files.ts'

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
  ],
  test: {
    name: 'node-compat',
    include: nodeCompatTestFiles,
    setupFiles: ['tests/setup.ts'],
  },
})
