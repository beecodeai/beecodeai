import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'drizzle-kit'

function resolveDbUrl(): string {
  if (process.env.BEECODEAI_DB_PATH) return process.env.BEECODEAI_DB_PATH
  const env = process.env.BEECODEAI_ENV || 'dev'
  if (env === 'prod') return join(homedir(), '.beecodeai', 'beecodeai.db')
  // dev: workdir-local data 目录，与 database.ts 一致
  // 用 import.meta.url + fileURLToPath 兼容 drizzle-kit 运行时不支持 import.meta.dirname
  const configDir = dirname(fileURLToPath(import.meta.url))
  return join(configDir, 'data', 'beecodeai-dev.db')
}

export default defineConfig({
  out: './drizzle',
  schema: './src/db/schema.ts',
  dialect: 'sqlite',
  dbCredentials: {
    url: resolveDbUrl(),
  },
})
