import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'drizzle-kit'

/** 检查路径是否为生产数据路径（~/.beecodeai*），与 database.ts 的 isProductionPath 一致 */
function isProductionPath(p: string): boolean {
  return p.startsWith(join(homedir(), '.beecodeai'))
}

/**
 * 根据 env 计算后缀：prod → ''，其他 → '-{env}'
 * ⚠️ 与 env-config.ts getEnvSuffixFor 保持一致，改一处需同步改另一处
 */
function envSuffix(env: string): string {
  return env === 'prod' ? '' : `-${env}`
}

/** 构建 DB 路径：prod→~/.beecodeai/beecodeai.db, dev→data/beecodeai-dev.db, v4→~/.beecodeai-v4/beecodeai-v4.db */
function resolveDbUrl(): string {
  const env = (process.env.BEECODEAI_ENV || 'dev').toLowerCase()

  if (process.env.BEECODEAI_DB_PATH) {
    // 防呆守卫：dev 环境不允许指向任何 ~/.beecodeai* 路径
    if (env === 'dev' && isProductionPath(process.env.BEECODEAI_DB_PATH)) {
      throw new Error(
        `[drizzle-kit] 拒绝执行: BEECODEAI_ENV=${env} 但 BEECODEAI_DB_PATH 指向生产路径 ${process.env.BEECODEAI_DB_PATH}\n` +
          '  开发环境请用 npm run dev（默认使用 dev 库）\n' +
          '  生产环境请设置 BEECODEAI_ENV=v4（systemd 已自动设置）',
      )
    }
    return process.env.BEECODEAI_DB_PATH
  }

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
