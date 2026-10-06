/**
 * 存量 attachments.createdByUserId 回填（任务 43681）。
 *
 * 迁移 0047 只加列，存量行 createdByUserId=NULL。本脚本把「已挂任务」的附件按
 * tasks.createdByUserId ?? tasks.ownerUserId 回填；孤儿（taskId IS NULL）与任务缺失/
 * 任务无创建者负责人的行保持 NULL（孤儿仅超管可读，fail-closed）。
 *
 * 只处理 createdByUserId IS NULL 的行；默认 dry-run，--apply 才写入；重复执行幂等
 * （第二次 backfillable=0，孤儿永远保持 NULL，所以 pending 会等于孤儿数）。
 * 放 src/ 是为了进生产镜像（scripts/ 不参与 server 构建）。
 */

import { fileURLToPath } from 'node:url'
import { and, sql as drizzleSql, eq, isNull } from 'drizzle-orm'
import { openDatabase, type ServerOrm } from './db/database.js'
import { attachments, tasks } from './db/schema.js'

export interface AttachmentCreatedByStateRow {
  id: number
  taskId: number | null
  taskOwnerUserId: number | null
}

export interface AttachmentCreatedByChange {
  attachmentId: number
  taskId: number
  toUserId: number
}

export interface AttachmentCreatedByPlan {
  summary: {
    pending: number
    backfillable: number
    orphans: number
    unresolved: number
  }
  changes: AttachmentCreatedByChange[]
  orphanIds: number[]
  unresolvedIds: number[]
}

/** 纯计划函数：输入当前待处理行，输出确定性回填计划；不触库、不写库。 */
export function planAttachmentCreatedByBackfill(
  rows: readonly AttachmentCreatedByStateRow[],
): AttachmentCreatedByPlan {
  const changes: AttachmentCreatedByChange[] = []
  const orphanIds: number[] = []
  const unresolvedIds: number[] = []
  for (const row of rows) {
    if (row.taskId === null) {
      orphanIds.push(row.id)
      continue
    }
    if (row.taskOwnerUserId === null) {
      unresolvedIds.push(row.id)
      continue
    }
    changes.push({
      attachmentId: row.id,
      taskId: Number(row.taskId),
      toUserId: Number(row.taskOwnerUserId),
    })
  }
  changes.sort((a, b) => a.attachmentId - b.attachmentId)
  orphanIds.sort((a, b) => a - b)
  unresolvedIds.sort((a, b) => a - b)
  return {
    summary: {
      pending: rows.length,
      backfillable: changes.length,
      orphans: orphanIds.length,
      unresolved: unresolvedIds.length,
    },
    changes,
    orphanIds,
    unresolvedIds,
  }
}

export async function loadAttachmentCreatedByState(
  orm: ServerOrm,
): Promise<AttachmentCreatedByStateRow[]> {
  return orm
    .select({
      id: attachments.id,
      taskId: attachments.taskId,
      taskOwnerUserId: drizzleSql<
        number | null
      >`COALESCE(${tasks.createdByUserId}, ${tasks.ownerUserId})`,
    })
    .from(attachments)
    .leftJoin(tasks, eq(attachments.taskId, tasks.id))
    .where(isNull(attachments.createdByUserId))
}

/** 单事务写入；条件带 createdByUserId IS NULL，重复执行/并发安全且幂等。 */
export async function applyAttachmentCreatedByBackfill(
  orm: ServerOrm,
  plan: AttachmentCreatedByPlan,
): Promise<void> {
  if (plan.changes.length === 0) return
  await orm.transaction(async (tx) => {
    for (const change of plan.changes) {
      await tx
        .update(attachments)
        .set({ createdByUserId: change.toUserId })
        .where(and(eq(attachments.id, change.attachmentId), isNull(attachments.createdByUserId)))
    }
  })
}

export function formatAttachmentCreatedByReport(
  plan: AttachmentCreatedByPlan,
  apply: boolean,
): string {
  const s = plan.summary
  const lines: string[] = []
  lines.push(`backfill-attachment-created-by ${apply ? 'APPLY' : 'DRY-RUN'}`)
  lines.push(
    'pending=' +
      s.pending +
      ' backfillable=' +
      s.backfillable +
      ' orphans=' +
      s.orphans +
      ' unresolved=' +
      s.unresolved,
  )
  if (plan.changes.length > 0)
    lines.push(
      'backfill(first 20): ' +
        plan.changes
          .slice(0, 20)
          .map((c) => `${c.attachmentId}->${c.toUserId}(task ${c.taskId})`)
          .join(','),
    )
  if (plan.orphanIds.length > 0)
    lines.push(`orphanIds(first 20): ${plan.orphanIds.slice(0, 20).join(',')}`)
  if (plan.unresolvedIds.length > 0)
    lines.push(`unresolvedIds(first 20): ${plan.unresolvedIds.slice(0, 20).join(',')}`)
  if (!apply) lines.push('(dry-run：未写入；加 --apply 执行)')
  return lines.join('\n')
}

export async function runAttachmentCreatedByBackfill(options: {
  orm: ServerOrm
  apply: boolean
  write?: (value: string) => void
}): Promise<AttachmentCreatedByPlan> {
  const write = options.write ?? ((value: string) => process.stdout.write(`${value}\n`))
  const plan = planAttachmentCreatedByBackfill(await loadAttachmentCreatedByState(options.orm))
  write(formatAttachmentCreatedByReport(plan, options.apply))
  if (options.apply) await applyAttachmentCreatedByBackfill(options.orm, plan)
  return plan
}

async function main(): Promise<void> {
  const apply = process.argv.slice(2).includes('--apply')
  const database = await openDatabase()
  try {
    await runAttachmentCreatedByBackfill({ orm: database.orm, apply })
  } finally {
    await database.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
