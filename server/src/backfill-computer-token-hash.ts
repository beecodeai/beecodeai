/**
 * 一次性运维脚本（PR1）：把 computers.computerToken 的旧令牌哈希后写入 computers.tokenHash。
 *
 * 用法（容器内）：
 *   bun dist/bin/backfill-computer-token-hash.js            # dry-run：只统计，不迁移、不写库
 *   bun dist/bin/backfill-computer-token-hash.js --apply    # 先执行迁移（0008），再回填
 *   bun dist/bin/backfill-computer-token-hash.js --verify   # 只检查，不迁移；有缺失时退出码 1
 *
 * 规则：只填 tokenHash 为 NULL 的在册电脑；绝不覆盖已存在的摘要（PR1 上线后重新 Enroll 的电脑
 * 安全）；逐台失败只记 computerId，不打印令牌；可重复执行。PR2 删除本文件。
 */
import { fileURLToPath } from 'node:url'
import { and, eq, isNull } from 'drizzle-orm'
import { COMPUTER_TOKEN_PATTERN, computerTokenHash } from './computer-token.js'
import type { ServerOrm } from './db/database.js'
import { openDatabase } from './db/database.js'
import { computers } from './db/schema.js'
import { createSecretBox, type SecretBox } from './secret-box.js'
import { SECRET_AAD } from './secret-fields.js'

export interface BackfillReport {
  total: number
  legacy: number
  alreadyHashed: number
  missing: number
  filled: number
  failed: Array<{ computerId: number; reason: string }>
}

export interface VerifyReport {
  total: number
  legacy: number
  missing: number
}

function readLegacyToken(box: SecretBox, raw: string): string {
  const inspection = box.inspect(raw)
  if (inspection.kind === 'encrypted') return box.open(SECRET_AAD.computersComputerToken, raw)
  if (inspection.kind === 'plaintext') return raw
  throw new Error(`unsupported legacy token envelope: ${inspection.kind}`)
}

function parseLegacyToken(token: string, computerId: number): string {
  const match = COMPUTER_TOKEN_PATTERN.exec(token)
  if (!match || Number(match[1]) !== computerId) throw new Error('legacy token format mismatch')
  return token
}

export async function backfillComputerTokenHashes(
  orm: ServerOrm,
  box: SecretBox,
): Promise<BackfillReport> {
  const rows = await orm
    .select({
      id: computers.id,
      computerToken: computers.computerToken,
      tokenHash: computers.tokenHash,
    })
    .from(computers)
    .where(isNull(computers.deletedAt))
    .orderBy(computers.id)
  const report: BackfillReport = {
    total: rows.length,
    legacy: 0,
    alreadyHashed: 0,
    missing: 0,
    filled: 0,
    failed: [],
  }
  for (const row of rows) {
    const computerId = Number(row.id)
    if (row.tokenHash !== null) {
      report.alreadyHashed += 1
      continue
    }
    if (row.computerToken === null) continue
    report.legacy += 1
    report.missing += 1
    try {
      const token = parseLegacyToken(readLegacyToken(box, row.computerToken), computerId)
      const updated = await orm
        .update(computers)
        .set({ tokenHash: computerTokenHash(token) })
        .where(and(eq(computers.id, computerId), isNull(computers.tokenHash)))
        .returning({ id: computers.id })
      if (updated.length === 0) {
        // 并发 Enroll 已经写入新摘要：不覆盖，按已处理计。
        report.alreadyHashed += 1
        report.missing -= 1
        continue
      }
      report.filled += 1
      report.missing -= 1
    } catch (error) {
      report.failed.push({
        computerId,
        reason: error instanceof Error ? error.message : 'unknown error',
      })
    }
  }
  return report
}

export async function verifyComputerTokenHashes(orm: ServerOrm): Promise<VerifyReport> {
  const rows = await orm
    .select({ computerToken: computers.computerToken, tokenHash: computers.tokenHash })
    .from(computers)
    .where(isNull(computers.deletedAt))
  const report: VerifyReport = { total: rows.length, legacy: 0, missing: 0 }
  for (const row of rows) {
    if (row.computerToken === null || row.computerToken === '') continue
    report.legacy += 1
    if (row.tokenHash === null) report.missing += 1
  }
  return report
}

function formatBackfillReport(report: BackfillReport): string {
  const lines = [
    `total=${report.total} legacy=${report.legacy} alreadyHashed=${report.alreadyHashed} missing=${report.missing} filled=${report.filled} failed=${report.failed.length}`,
  ]
  for (const failure of report.failed)
    lines.push(`failed computerId=${failure.computerId} reason=${failure.reason}`)
  return lines.join('\n')
}

function formatVerifyReport(report: VerifyReport): string {
  return `total=${report.total} legacy=${report.legacy} missing=${report.missing}`
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2))
  const unknown = [...args].filter((arg) => arg !== '--apply' && arg !== '--verify')
  if (unknown.length > 0) {
    console.error('usage: backfill-computer-token-hash.js [--apply | --verify]')
    process.exitCode = 2
    return
  }
  if (args.has('--apply') && args.has('--verify')) {
    console.error('usage: --apply and --verify are mutually exclusive')
    process.exitCode = 2
    return
  }
  const apply = args.has('--apply')
  const verify = args.has('--verify')
  const database = await openDatabase(undefined, { migrate: apply })
  try {
    if (verify) {
      const report = await verifyComputerTokenHashes(database.orm)
      console.log(formatVerifyReport(report))
      if (report.missing > 0) process.exitCode = 1
      return
    }
    if (!apply) {
      const report = await verifyComputerTokenHashes(database.orm)
      console.log(formatVerifyReport(report))
      console.log('dry-run: --apply writes hashes for computers with missing tokenHash')
      return
    }
    const report = await backfillComputerTokenHashes(database.orm, createSecretBox())
    console.log(formatBackfillReport(report))
    if (report.failed.length > 0) process.exitCode = 1
  } finally {
    await database.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
