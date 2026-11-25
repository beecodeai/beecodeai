import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { serverSettings } from './db/schema.js'

/**
 * 服务器级产品设置：单行（id=1），没有行就是默认值。
 *
 * 目前只有一个开关：是否允许服务端向云端发送每日运行状态（checkup）。
 * 默认开启，保持新装和升级后的行为不变。
 */

export const SERVER_SETTINGS_ID = 1
export const DEFAULT_REPORT_USAGE_STATS = true

export interface ServerSettingsView {
  reportUsageStats: boolean
  updatedAt: number | null
}

export async function readServerSettings(orm: ServerOrm): Promise<ServerSettingsView> {
  const [row] = await orm
    .select({
      reportUsageStats: serverSettings.reportUsageStats,
      updatedAt: serverSettings.updatedAt,
    })
    .from(serverSettings)
    .where(eq(serverSettings.id, SERVER_SETTINGS_ID))
    .limit(1)
  if (!row) return { reportUsageStats: DEFAULT_REPORT_USAGE_STATS, updatedAt: null }
  return { reportUsageStats: row.reportUsageStats, updatedAt: row.updatedAt }
}

/** checkup 每轮调用：任何读取失败都按关闭处理，不把偏好读失败变成一次上报。 */
export async function readReportUsageStats(orm: ServerOrm): Promise<boolean> {
  return (await readServerSettings(orm)).reportUsageStats
}
