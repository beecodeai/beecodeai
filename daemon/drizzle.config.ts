import { defineConfig } from 'drizzle-kit'
import { resolveDataPaths } from './src/db/data-paths'

/**
 * Drizzle 主库路径：与 daemon 共用 `data-paths` 的唯一实现。
 *
 * 不能直接 import `db/database.ts`：它静态导入 `bun:sqlite`，drizzle-kit 在 Node
 * 下加载配置会失败。`data-paths` 只依赖 `node:path` 与 `env-config`，两种运行时都能加载。
 *
 * 默认路径：dev → 仓库根 `data/beecodeai-dev.db`；部署代号 → `~/.beecodeai-<代号>/beecodeai-<代号>.db`；
 * 显式 `BEECODEAI_DIR` → 该目录下的同一文件名。
 */
export const dbUrl = resolveDataPaths().dbPath

export default defineConfig({
  out: './drizzle',
  schema: './src/db/schema.ts',
  dialect: 'sqlite',
  dbCredentials: {
    url: dbUrl,
  },
})
