import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'drizzle-kit'

/** 生产库默认路径，与 database.ts 保持一致 */
const PROD_DEFAULT_DB = join(homedir(), '.beecodeai-v4', 'beecodeai-v4.db')

function resolveDbUrl(): string {
  if (process.env.BEECODEAI_DB_PATH) {
    const env = (process.env.BEECODEAI_ENV || 'dev').toLowerCase()
    // 防呆守卫：与 database.ts 一致，非 prod 环境不允许指向生产库
    if (env !== 'prod' && process.env.BEECODEAI_DB_PATH === PROD_DEFAULT_DB) {
      throw new Error(
        `[drizzle-kit] 拒绝执行: BEECODEAI_ENV=${env} 但 BEECODEAI_DB_PATH 指向生产库 ${PROD_DEFAULT_DB}\n` +
          '  开发环境请用 npm run dev（默认使用 dev 库）\n' +
          '  生产环境请设置 BEECODEAI_ENV=prod（systemd 已自动设置）',
      )
    }
    return process.env.BEECODEAI_DB_PATH
  }
  const env = (process.env.BEECODEAI_ENV || 'dev').toLowerCase()
  if (env === 'prod') return join(homedir(), '.beecodeai-v4', 'beecodeai-v4.db')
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
