/**
 * 存量明文一次性加密（SEC-01）。
 *
 * 设计要点：
 * - **keyset 分页**（主键升序、批 500，不用 OFFSET、不全量 load），每批一个短事务。
 * - **CAS 写回**：`UPDATE ... SET col=sealed WHERE pk=? AND col=<读到的明文>`；只有仍等于读到时才写，
 *   并发修改时 rowCount=0 直接 fail loud（启动迁移在 listen 前，正常不会有并发）。
 * - **幂等**：非空且以 `enc:` 开头 → 只做结构校验，不重复加密；`''` 视为空不变。
 * - **fail loud**：未知 scheme、坏信封一律抛错，绝不按明文再加密（防双重加密）。
 * - `apply=false` 为 dry-run：只统计不写入。
 */
import { sql } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import type { SecretBox } from './secret-box.js'
import { SECRET_COLUMNS, type SecretColumn } from './secret-fields.js'

const BATCH_SIZE = 500

export type SecretColumnState = {
  table: string
  column: string
  aad: string
  empty: number
  encrypted: number
  plaintext: number
}

export type SecretMigrationReport = {
  apply: boolean
  columns: SecretColumnState[]
  /** 本次真正写入的密文行数（apply=false 时为 0）。 */
  encryptedNow: number
  /** 读取时已经是密文的行数。 */
  alreadyEncrypted: number
  /** 读取时是明文的行数。 */
  plaintext: number
}

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

type SecretRow = { pk: string | number; value: string | null }

function columnRef(column: string, alias: string): string {
  return `${identifier(column)} AS ${alias}`
}

async function readBatch(
  orm: ServerOrm,
  target: SecretColumn,
  after: string | number,
): Promise<SecretRow[]> {
  const result = await orm.execute<SecretRow>(sql`
    SELECT ${sql.raw(columnRef(target.primaryKey, 'pk'))}, ${sql.raw(columnRef(target.column, 'value'))}
    FROM ${sql.raw(identifier(target.table))}
    WHERE ${sql.raw(identifier(target.primaryKey))} > ${after}
    ORDER BY ${sql.raw(identifier(target.primaryKey))} ASC
    LIMIT ${BATCH_SIZE}
  `)
  return result.rows
}

function initialState(target: SecretColumn): string | number {
  return target.numericKey ? 0 : ''
}

async function encryptColumn(
  orm: ServerOrm,
  target: SecretColumn,
  box: SecretBox,
  apply: boolean,
  state: SecretColumnState,
): Promise<number> {
  let after = initialState(target)
  let encryptedNow = 0
  for (;;) {
    const rows = await readBatch(orm, target, after)
    if (rows.length === 0) break
    const last = rows[rows.length - 1]
    if (!last) break
    after = last.pk

    const pending: Array<{ pk: string | number; plaintext: string; sealed: string }> = []
    for (const row of rows) {
      const value = row.value
      if (value === null || value === '') {
        state.empty += 1
        continue
      }
      const inspection = box.inspect(value)
      if (inspection.kind === 'encrypted') {
        // 已加密：结构校验（不深解）；未知/坏结构会抛，绝不会落到"按明文再加密"。
        box.assertEncryptedStructure(value)
        state.encrypted += 1
        continue
      }
      if (inspection.kind === 'unknown-scheme')
        throw new Error(
          `Secret migration aborted: ${target.table}.${target.column} contains unknown scheme "${inspection.scheme}"`,
        )
      state.plaintext += 1
      if (apply) pending.push({ pk: row.pk, plaintext: value, sealed: box.seal(target.aad, value) })
    }

    if (apply && pending.length > 0) {
      await orm.transaction(async (tx) => {
        for (const item of pending) {
          const result = await tx.execute(sql`
            UPDATE ${sql.raw(identifier(target.table))}
            SET ${sql.raw(identifier(target.column))} = ${item.sealed}
            WHERE ${sql.raw(identifier(target.primaryKey))} = ${item.pk}
              AND ${sql.raw(identifier(target.column))} = ${item.plaintext}
          `)
          const rowCount = (result as { rowCount?: number | null }).rowCount ?? 0
          if (rowCount !== 1)
            throw new Error(
              `Secret migration aborted: concurrent change on ${target.table}.${target.column} pk=${String(item.pk)}`,
            )
          encryptedNow += 1
        }
      })
    }
  }
  return encryptedNow
}

export async function encryptExistingSecrets(
  orm: ServerOrm,
  box: SecretBox,
  options: { apply: boolean },
): Promise<SecretMigrationReport> {
  const columns: SecretColumnState[] = []
  let encryptedNow = 0
  for (const target of SECRET_COLUMNS) {
    const state: SecretColumnState = {
      table: target.table,
      column: target.column,
      aad: target.aad,
      empty: 0,
      encrypted: 0,
      plaintext: 0,
    }
    encryptedNow += await encryptColumn(orm, target, box, options.apply, state)
    columns.push(state)
  }
  const alreadyEncrypted = columns.reduce((sum, c) => sum + c.encrypted, 0)
  const plaintext = columns.reduce((sum, c) => sum + c.plaintext, 0)
  return { apply: options.apply, columns, encryptedNow, alreadyEncrypted, plaintext }
}

/** 启动复核：所有登记列不得再有明文/未知 scheme（只做前缀分类，不深解）。 */
export async function assertNoPlaintextSecrets(orm: ServerOrm, box: SecretBox): Promise<void> {
  for (const target of SECRET_COLUMNS) {
    let after = initialState(target)
    for (;;) {
      const rows = await readBatch(orm, target, after)
      if (rows.length === 0) break
      const last = rows[rows.length - 1]
      if (!last) break
      after = last.pk
      for (const row of rows) {
        const value = row.value
        if (value === null || value === '') continue
        const inspection = box.inspect(value)
        if (inspection.kind === 'plaintext')
          throw new Error(
            `Secret verification failed: plaintext remains in ${target.table}.${target.column}`,
          )
        if (inspection.kind === 'unknown-scheme')
          throw new Error(
            `Secret verification failed: unknown scheme "${inspection.scheme}" in ${target.table}.${target.column}`,
          )
      }
    }
  }
}

/** 每张涉及表取第一个 `enc:` 值深解，错钥/坏密文即启动失败（canary）。 */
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

/** 诊断/回填 CLI 的深解校验：全量 open，任一解不开或残留明文即抛错。 */
export async function verifyExistingSecrets(orm: ServerOrm, box: SecretBox): Promise<void> {
  for (const target of SECRET_COLUMNS) {
    let after = initialState(target)
    for (;;) {
      const rows = await readBatch(orm, target, after)
      if (rows.length === 0) break
      const last = rows[rows.length - 1]
      if (!last) break
      after = last.pk
      for (const row of rows) {
        const value = row.value
        if (value === null || value === '') continue
        const inspection = box.inspect(value)
        if (inspection.kind === 'plaintext')
          throw new Error(`Plaintext secret remains in ${target.table}.${target.column}`)
        if (inspection.kind === 'unknown-scheme')
          throw new Error(
            `Unknown scheme "${inspection.scheme}" in ${target.table}.${target.column}`,
          )
        box.open(target.aad, value)
      }
    }
  }
}

export function formatSecretMigrationReport(report: SecretMigrationReport): string {
  const lines: string[] = []
  lines.push(`secret-encryption ${report.apply ? 'APPLY' : 'DRY-RUN'}`)
  for (const column of report.columns)
    lines.push(
      `${column.table}.${column.column}: plaintext=${column.plaintext} encrypted=${column.encrypted} empty=${column.empty}`,
    )
  lines.push(
    `total: plaintext=${report.plaintext} encryptedNow=${report.encryptedNow} alreadyEncrypted=${report.alreadyEncrypted}`,
  )
  if (!report.apply) lines.push('(dry-run：未写入；加 --apply 执行)')
  return lines.join('\n')
}
