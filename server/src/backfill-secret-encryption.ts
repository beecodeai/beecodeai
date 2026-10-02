/**
 * 存量敏感字段回填/校验 CLI（SEC-01）。
 *
 * Server 启动时会自动执行同一次迁移（listen 之前）；本脚本用于独立诊断、预演与校验：
 * ```bash
 * node dist/backfill-secret-encryption.js              # 默认 dry-run：只统计
 * node dist/backfill-secret-encryption.js --apply      # 写入密文（幂等、可重跑）
 * node dist/backfill-secret-encryption.js --verify     # 全量深解校验，残留明文/坏密文 exit 1
 * node dist/backfill-secret-encryption.js --no-migrate # 连接时不应用 DDL（对齐 CLAUDE.md 约定）
 * ```
 */
import { fileURLToPath } from 'node:url'
import { openDatabase } from './db/database.js'
import { createSecretBox } from './secret-box.js'
import {
  encryptExistingSecrets,
  formatSecretMigrationReport,
  verifyExistingSecrets,
} from './secret-migration.js'

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2))
  const apply = args.has('--apply')
  const verify = args.has('--verify')
  const noMigrate = args.has('--no-migrate')
  const database = await openDatabase(undefined, noMigrate ? { migrate: false } : {})
  try {
    const box = createSecretBox()
    if (!verify || apply) {
      const report = await encryptExistingSecrets(database.orm, box, { apply })
      process.stdout.write(`${formatSecretMigrationReport(report)}\n`)
    }
    if (verify) {
      await verifyExistingSecrets(database.orm, box)
      process.stdout.write('secret-encryption verify: ok\n')
    }
  } finally {
    await database.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
