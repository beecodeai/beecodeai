import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'drizzle-kit'

/** 根据 env 计算后缀：prod → ''，其他 → '-{env}' */
function envSuffix(env: string): string {
  return env === 'prod' ? '' : `-${env}`
}

/** 构建 DB 路径：prod→~/.beecodeai/beecodeai.db, dev→data/beecodeai-dev.db, v4→~/.beecodeai-v4/beecodeai-v4.db */
function resolveDbUrl(): string {
  if (process.env.BEECODEAI_DB_PATH) {
    return process.env.BEECODEAI_DB_PATH
  }
  const env = (process.env.BEECODEAI_ENV || 'dev').toLowerCase()
  const configDir = dirname(fileURLToPath(import.meta.url))

  if (env === 'dev') {
    return join(configDir, 'data', 'beecodeai-dev.db')
  }
  const suffix = envSuffix(env)
  return join(homedir(), `.beecodeai${suffix}`, `beecodeai${suffix}.db`)
}

export default defineConfig({
  out: './drizzle',
  schema: './src/db/schema.ts',
  dialect: 'sqlite',
  dbCredentials: {
    url: resolveDbUrl(),
  },
})
