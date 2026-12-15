/**
 * 数据根 → 数据库路径的唯一解析。
 *
 * 独立成模块是为了让 `drizzle.config.ts`（Node 环境下由 drizzle-kit 加载）也能引用，
 * 而不经过 `db/database.ts` —— 后者静态导入 `bun:sqlite`，Node 加载会失败。
 *
 * 只允许 import `node:path` 与 `env-config`；不要在这里引入 drizzle / bun:sqlite。
 */

import { join } from 'node:path'
import { getBeecodeaiDir, getEnvSuffix } from '../env-config'

export interface DataPaths {
  /** 本部署数据根（`~/.beecodeai-<代号>` 或显式 `BEECODEAI_DIR`）。 */
  dataDir: string
  /** 本部署主业务库。 */
  dbPath: string
}

/** 由数据根与运行时环境后缀派生主库路径；daemon 与 drizzle-kit 共用。 */
export function resolveDataPaths(): DataPaths {
  const dataDir = getBeecodeaiDir()
  return { dataDir, dbPath: join(dataDir, `beecodeai${getEnvSuffix()}.db`) }
}
