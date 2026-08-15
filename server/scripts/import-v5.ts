/**
 * v5 快照导入 v6 Server 库的 CLI 工具（可复用，幂等）。
 *
 * 用法（在 server/ 目录下）：
 *   npx tsx scripts/import-v5.ts \
 *     --db ~/.beecodeai-v6/server/data/server.db \
 *     --snapshot ~/v5-import/beecodeai-v5-backup.db \
 *     --uploads ~/v5-import/uploads --uploads ~/v5-import/uploads-v4 \
 *     --attachments ~/.beecodeai-v6/server/attachments \
 *     --computer computer_xxx
 *
 * --uploads 可重复传入多代数据目录（按序查找，先新版后旧版），
 * 用于恢复 v4→v5 导入时未跟随拷贝的附件文件。
 *
 * 快照用 sqlite 原生在线备份生成：
 *   sqlite3 -readonly ~/.beecodeai-v5/beecodeai-v5.db ".backup '<snapshot>'"
 *
 * 执行前请停止 beecodeai-server（避免内存态与调度竞态）。脚本会清空目标库
 * 业务表（保留 computers / __server_migrations）后全量导入，可重复执行。
 */

import { parseArgs } from 'node:util'
import Database from 'better-sqlite3'
import { migrateServerDatabase } from '../src/db/migrations.js'
import { runV5Import } from '../src/services/v5-import.js'

interface CliArgs {
  db: string
  snapshot: string
  uploads: string[]
  attachments: string
  computer: string
}

function parseCliArgs(): CliArgs {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      snapshot: { type: 'string' },
      uploads: { type: 'string', multiple: true },
      attachments: { type: 'string' },
      computer: { type: 'string' },
    },
  })
  const args = {
    db: values.db,
    snapshot: values.snapshot,
    uploads: values.uploads ?? [],
    attachments: values.attachments,
    computer: values.computer,
  } as CliArgs
  for (const key of ['db', 'snapshot', 'attachments', 'computer'] as const) {
    if (!args[key]) {
      console.error(`Missing required argument: --${key}`)
      process.exit(2)
    }
  }
  if (args.uploads.length === 0) {
    console.error('Missing required argument: --uploads (repeatable, newest generation first)')
    process.exit(2)
  }
  return args
}

function main(): void {
  const args = parseCliArgs()
  const source = new Database(args.snapshot, { readonly: true })
  const target = new Database(args.db)
  migrateServerDatabase(target)
  try {
    const report = runV5Import({
      target,
      source,
      computerId: args.computer,
      uploadsDirs: args.uploads,
      attachmentDir: args.attachments,
    })
    console.log('导入完成，对账报告：')
    for (const row of report.tables)
      console.log(
        `  ${row.table}: source=${row.source} imported=${row.imported} dropped=${row.dropped}`,
      )
    console.log(
      `  agents: source=${report.agents.source} imported=${report.agents.imported} dropped=${report.agents.dropped} (external runtime)`,
    )
    if (report.stubRepos.length > 0)
      console.log(`  补建 repo 桩（v5 已删 repo 但任务仍在）：${report.stubRepos.join(', ')}`)
    console.log(
      `  taskEvents: source=${report.taskEvents.source} imported=${report.taskEvents.imported} dropped=${report.taskEvents.dropped} (stage_changed)`,
    )
    const attachment = report.attachments
    console.log(
      `  attachments: files=${attachment.filesFound} imported=${attachment.imported} orphans=${attachment.orphans} missing=${attachment.missing}`,
    )
    if (attachment.missingRefs.length > 0) {
      console.log('  死引用（事件文本保留原引用，文件缺失）：')
      for (const ref of attachment.missingRefs) console.log(`    ${ref}`)
    }
    if (attachment.orphans > 0)
      console.log(`  孤儿文件（未被引用，未迁移）：${attachment.orphans} 个`)
  } finally {
    source.close()
    target.close()
  }
}

main()
