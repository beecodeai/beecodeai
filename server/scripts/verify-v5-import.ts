/**
 * v5 导入结果验证工具（导入后运行）。
 *
 * 用法（在 server/ 目录下）：
 *   npx tsx scripts/verify-v5-import.ts \
 *     --db ~/.beecodeai-v6/server/data/server.db \
 *     --snapshot ~/v5-import/beecodeai-v5-backup.db \
 *     --attachments ~/.beecodeai-v6/server/attachments \
 *     --uploads ~/.beecodeai-v5/uploads --uploads ~/.beecodeai-v4/uploads
 *
 * 校验项：
 * 1. 全量 taskEvents 走 v6 读取校验（taskEventAuthor 对不合规行会抛错）
 * 2. PRAGMA foreign_key_check 为空
 * 3. 抽样对比 v5/v6 任务（最老/最新/open/recurring/带附件）
 * 4. 附件 sha256 与源文件逐字节一致（抽查 10 个）
 * 5. workflowStage / sessions 终态 / open 任务数概览
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import Database from 'better-sqlite3'
import { taskEventAuthor } from '../src/task-events.js'

interface Args {
  db: string
  snapshot: string
  attachments: string
  uploads: string[]
}

function parseArgsOrExit(): Args {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      snapshot: { type: 'string' },
      attachments: { type: 'string' },
      uploads: { type: 'string', multiple: true },
    },
  })
  const args = {
    db: values.db,
    snapshot: values.snapshot,
    attachments: values.attachments,
    uploads: values.uploads ?? [],
  } as Args
  for (const key of ['db', 'snapshot', 'attachments'] as const) {
    if (!args[key]) {
      console.error(`Missing required argument: --${key}`)
      process.exit(2)
    }
  }
  return args
}

function main(): void {
  const args = parseArgsOrExit()
  const v6 = new Database(args.db, { readonly: true })
  const v5 = new Database(args.snapshot, { readonly: true })

  let read = 0
  for (const row of v6
    .prepare('SELECT authorType,authorId,authorTaskId FROM taskEvents')
    .iterate() as Iterable<Record<string, unknown>>) {
    taskEventAuthor(row)
    read += 1
  }
  console.log(`taskEvents v6 读取校验通过: ${read}`)
  console.log(`foreign_key_check: ${JSON.stringify(v6.pragma('foreign_key_check'))}`)

  const samples = (
    v5.prepare('SELECT id FROM tasks ORDER BY created_at LIMIT 5').all() as Array<{ id: string }>
  )
    .concat(
      v5.prepare('SELECT id FROM tasks ORDER BY created_at DESC LIMIT 5').all() as Array<{
        id: string
      }>,
    )
    .concat(
      v5.prepare("SELECT id FROM tasks WHERE status='open' LIMIT 3").all() as Array<{ id: string }>,
    )
    .concat(
      v5.prepare('SELECT id FROM tasks WHERE is_recurring=1 LIMIT 3').all() as Array<{
        id: string
      }>,
    )
    .concat(
      v5
        .prepare("SELECT id FROM tasks WHERE description LIKE '%attachment://%' LIMIT 4")
        .all() as Array<{ id: string }>,
    )
    .map((row) => row.id)
  let mismatch = 0
  for (const id of new Set(samples)) {
    const v5c = (
      v5
        .prepare("SELECT COUNT(*) AS n FROM task_events WHERE task_id=? AND type='comment'")
        .get(id) as {
        n: number
      }
    ).n
    const v6c = (
      v6
        .prepare("SELECT COUNT(*) AS n FROM taskEvents WHERE taskId=? AND type='comment'")
        .get(id) as {
        n: number
      }
    ).n
    const t5 = v5.prepare('SELECT title,status FROM tasks WHERE id=?').get(id) as {
      title: string
      status: string
    }
    const t6 = v6.prepare('SELECT title,status FROM tasks WHERE id=?').get(id) as {
      title: string
      status: string
    }
    if (v5c !== v6c || t5.title !== t6.title || t5.status !== t6.status) {
      mismatch += 1
      console.log(
        `MISMATCH ${id}: comments ${v5c}/${v6c} title ${t5.title}/${t6.title} status ${t5.status}/${t6.status}`,
      )
    }
  }
  console.log(`抽样任务对比: ${new Set(samples).size} 个, 不一致 ${mismatch}`)

  const refs = v6
    .prepare('SELECT id,extension,sizeBytes,createdAt FROM attachments LIMIT 10')
    .all() as Array<{
    id: string
    extension: string
    sizeBytes: number
    createdAt: number
  }>
  let hashOk = 0
  for (const ref of refs) {
    const date = new Date(ref.createdAt)
    const dir = `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}${String(date.getUTCDate()).padStart(2, '0')}`
    const rel = `${dir}/${ref.id}.${ref.extension}`
    for (const root of args.uploads) {
      try {
        const bytes = readFileSync(`${root}/${rel}`)
        const v6bytes = readFileSync(`${args.attachments}/${rel}`)
        const same =
          createHash('sha256').update(bytes).digest('hex') ===
            createHash('sha256').update(v6bytes).digest('hex') && bytes.length === ref.sizeBytes
        if (same) hashOk += 1
        break
      } catch {
        // 尝试下一个数据目录
      }
    }
  }
  console.log(`附件 sha256 抽查: ${refs.length} 个中 ${hashOk} 个一致`)

  console.log(
    'workflowStage:',
    JSON.stringify(
      v6.prepare('SELECT workflowStage, COUNT(*) AS n FROM tasks GROUP BY 1 ORDER BY n DESC').all(),
    ),
  )
  console.log(
    'sessions:',
    JSON.stringify(
      v6
        .prepare(
          'SELECT desiredState,desiredReason,lastStatus, COUNT(*) AS n FROM sessions GROUP BY 1,2,3',
        )
        .all(),
    ),
  )
  console.log(
    'open tasks:',
    JSON.stringify(v6.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status='open'").get()),
  )
  console.log(
    'recurring open:',
    JSON.stringify(
      v6.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status='open' AND isRecurring=1").get(),
    ),
  )
  v6.close()
  v5.close()
}

main()
