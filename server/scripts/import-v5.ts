/**
 * v5 快照导入 v6 Server 库的 CLI 工具（可复用，幂等）。
 *
 * 用法（在 server/ 目录下）：
 *   npx tsx scripts/import-v5.ts \
 *     --db ~/.beecodeai-v6/server/data/server.db \
 *     --snapshot ~/v5-import/beecodeai-v5-backup.db \
 *     --uploads ~/v5-import/uploads --uploads ~/v5-import/uploads-v4 \
 *     --attachments ~/.beecodeai-v6/server/attachments \
 *     --computer 3
 *
 * --uploads 可重复传入多代数据目录（按序查找，先新版后旧版），
 * 用于恢复 v4→v5 导入时未跟随拷贝的附件文件。
 * --computer 是目标库 computers 表的数字 id（SELECT id,name FROM computers 查看）。
 *
 * 快照用 sqlite 原生在线备份生成：
 *   sqlite3 -readonly ~/.beecodeai-v5/beecodeai-v5.db ".backup '<snapshot>'"
 *
 * 执行前请停止 beecodeai-server（避免内存态与调度竞态）。重复导入按全新部署处理
 * （Boss 拍板）：导入前先备份并清理目标数据——server.db 由运维按 #509 流程备份，
 * 业务表由本脚本清空（保留 computers / __server_migrations），附件目录需先备份
 * 并清空后再用（脚本假设附件目录为全新状态）。数字 ID 由确定性规则分配
 * （v5-import-ids.ts），重导结果一致。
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
  computer: number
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
    computer: Number(values.computer),
  } as CliArgs
  for (const key of ['db', 'snapshot', 'attachments'] as const) {
    if (!args[key]) {
      console.error(`Missing required argument: --${key}`)
      process.exit(2)
    }
  }
  if (!Number.isInteger(args.computer) || args.computer <= 0) {
    console.error('Missing or invalid argument: --computer (positive integer computer id)')
    process.exit(2)
  }
  if (args.uploads.length === 0) {
    console.error('Missing required argument: --uploads (repeatable, newest generation first)')
    process.exit(2)
  }
  return args
}

function fmtRange(range: { min: number; max: number } | null): string {
  return range ? `${range.min}..${range.max}` : '(空)'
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
      console.log(`  补建 repo 桩（占 repo ID 小段）：${report.stubRepos.join(', ')}`)
    if (report.deadAuthors.length > 0) {
      console.log(`  死事件 author 墓碑（agents 表无行，UI 显示已删除 Agent）：`)
      for (const item of report.deadAuthors)
        console.log(`    #${item.tombstoneId} ← ${item.slug}（${item.events} 条事件）`)
    }
    if (report.renamedNames.length > 0) {
      console.log('  名称消歧（NOCASE 撞名追加后缀）：')
      for (const item of report.renamedNames)
        console.log(`    ${item.table}.${item.key}: ${item.from} → ${item.to}`)
    }
    if (report.droppedCredentialRefs.length > 0) {
      console.log('  剔除的死凭证引用（任务保持，引用删除）：')
      for (const item of report.droppedCredentialRefs)
        console.log(`    ${item.task} → ${item.credential}`)
    }
    if (report.droppedAgentChanges > 0)
      console.log(`  剔除 agentChanges 死条目：${report.droppedAgentChanges} 处`)
    console.log(
      `  mention 重写：rewritten=${report.mentions.rewritten} keptUnmapped=${report.mentions.keptUnmapped}（死引用/别名保留）`,
    )
    const ranges = report.idRanges
    console.log(
      `  ID 区间：repos ${fmtRange(ranges.repos)} tasks ${fmtRange(ranges.tasks)} agents ${fmtRange(ranges.agents)} 墓碑 ${fmtRange(ranges.deadAuthors)} sessions ${fmtRange(ranges.sessions)} providers ${fmtRange(ranges.modelProviders)} credentials ${fmtRange(ranges.credentials)}`,
    )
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
