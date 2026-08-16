import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const bunSqliteShim = fileURLToPath(new URL('./tests/support/bun-sqlite-node.ts', import.meta.url))
const sqliteAliases = {
  'bun:sqlite': bunSqliteShim,
  'drizzle-orm/bun-sqlite': 'drizzle-orm/better-sqlite3',
}

export default defineConfig({
  plugins: [
    {
      name: 'bun-sqlite-node-test-shim',
      enforce: 'pre',
      resolveId(id) {
        return id === 'bun:sqlite' ? bunSqliteShim : null
      },
    },
  ],
  resolve: { alias: sqliteAliases },
  test: {
    alias: sqliteAliases,
    globalSetup: ['tests/global-setup.ts'],
    projects: [
      {
        test: {
          alias: sqliteAliases,
          name: 'unit',
          include: ['tests/**/*.test.ts'],
          setupFiles: ['tests/setup.ts'],
        },
      },
    ],
  },
})
