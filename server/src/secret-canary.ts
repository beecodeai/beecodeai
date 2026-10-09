import { sql } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import type { SecretBox } from './secret-box.js'
import { SECRET_COLUMNS } from './secret-fields.js'

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/**
 * 启动密文健康检查（SEC-01 canary）：每张涉及表取第一个 `enc:` 值深解，
 * 错钥/坏密文即启动失败、容器 unhealthy。
 *
 * 这里只做只读 canary，不做存量明文迁移：fresh / 转换后的库不存在明文，
 * 明文迁移由一次性转换流程（rebaseline）负责，不进 Server 启动路径。
 */
export async function assertSecretCanaries(orm: ServerOrm, box: SecretBox): Promise<void> {
  const seen = new Set<string>()
  for (const target of SECRET_COLUMNS) {
    const key = `${target.table}:${target.column}`
    if (seen.has(key)) continue
    seen.add(key)
    const result = await orm.execute<{ value: string }>(sql`
      SELECT ${sql.raw(identifier(target.column))} AS value
      FROM ${sql.raw(identifier(target.table))}
      WHERE ${sql.raw(identifier(target.column))} LIKE 'enc:%'
      ORDER BY ${sql.raw(identifier(target.primaryKey))} ASC
      LIMIT 1
    `)
    const value = result.rows[0]?.value
    if (value !== undefined && value !== '') box.open(target.aad, value)
  }
}
