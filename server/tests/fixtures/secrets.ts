import { sql } from 'drizzle-orm'
import type { ServerOrm } from '../../src/db/database.js'
import { createSecretBox } from '../../src/secret-box.js'
import { SECRET_COLUMNS } from '../../src/secret-fields.js'

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/**
 * 测试夹具：把 raw SQL / ORM 直插进库的明文敏感列转成密文。
 *
 * 生产已不在启动路径做明文迁移（fresh / 转换后的库无明文）。这里仅服务测试里
 * 直接 INSERT 明文的场景，用与生产同款的 secret box 就地封装；只处理小批量。
 */
export async function encryptSeededSecrets(orm: ServerOrm): Promise<void> {
  const box = createSecretBox()
  for (const target of SECRET_COLUMNS) {
    const rows = await orm.execute<{ pk: string | number; value: string | null }>(sql`
      SELECT ${sql.raw(`${identifier(target.primaryKey)} AS pk`)}, ${sql.raw(`${identifier(target.column)} AS value`)}
      FROM ${sql.raw(identifier(target.table))}
      ORDER BY ${sql.raw(identifier(target.primaryKey))} ASC
    `)
    for (const row of rows.rows) {
      const value = row.value
      if (value === null || value === '') continue
      const inspection = box.inspect(value)
      if (inspection.kind === 'encrypted') continue
      if (inspection.kind === 'unknown-scheme')
        throw new Error(
          `encryptSeededSecrets: unknown scheme "${inspection.scheme}" in ${target.table}.${target.column}`,
        )
      await orm.execute(sql`
        UPDATE ${sql.raw(identifier(target.table))}
        SET ${sql.raw(identifier(target.column))} = ${box.seal(target.aad, value)}
        WHERE ${sql.raw(identifier(target.primaryKey))} = ${row.pk}
      `)
    }
  }
}
