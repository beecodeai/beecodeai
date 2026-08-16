/**
 * v5 导入结果验证工具（导入后运行）。任一验证项不一致即以非 0 退出。
 *
 * 用法（在 server/ 目录下）：
 *   npx tsx scripts/verify-v5-import.ts \
 *     --db ~/.beecodeai-v6/server/data/server.db \
 *     --snapshot ~/v5-import/beecodeai-v5-backup.db \
 *     --attachments ~/.beecodeai-v6/server/attachments \
 *     --uploads ~/.beecodeai-v5/uploads --uploads ~/.beecodeai-v4/uploads
 *
 * 校验项（全部通过才退出 0）：
 * 1. 全量 taskEvents 走 v6 读取校验（taskEventAuthor 对不合规行会抛错）
 * 2. PRAGMA foreign_key_check 为空
 * 3. ID 映射对账：按 v5-import-ids.ts 规则独立重建映射，全量核对
 *    v6 各表主键与映射一致、数字引用（agentIds/repoId/credentialIds）正确
 * 4. 抽样对比 v5/v6 任务（最老/最新/open/recurring/带附件 + agentIds 数字化）
 * 5. 附件 sha256 与源文件逐字节一致（抽查 10 个；--uploads 为必填输入）
 * 6. workflowStage / sessions 终态 / open 任务数概览
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import Database from 'better-sqlite3'
import { buildV5IdMaps } from '../src/services/v5-import-ids.js'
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
  if (args.uploads.length === 0) {
    console.error(
      'Missing required argument: --uploads (repeatable, source upload dirs for attachment hash check)',
    )
    process.exit(2)
  }
  return args
}

function main(): void {
  const args = parseArgsOrExit()
  const v6 = new Database(args.db, { readonly: true })
  const v5 = new Database(args.snapshot, { readonly: true })
  const maps = buildV5IdMaps(v5).maps
  const failures: string[] = []

  let read = 0
  for (const row of v6
    .prepare('SELECT authorType,authorId,authorTaskId FROM taskEvents')
    .iterate() as Iterable<Record<string, unknown>>) {
    taskEventAuthor(row)
    read += 1
  }
  console.log(`taskEvents v6 读取校验通过: ${read}`)
  const fkViolations = v6.pragma('foreign_key_check') as unknown[]
  console.log(`foreign_key_check: ${JSON.stringify(fkViolations)}`)
  if (fkViolations.length > 0) failures.push(`foreign_key_check 非空: ${fkViolations.length} 行`)

  // ID 映射对账：v6 表主键集合应与独立重建的映射完全一致
  const idSet = (rows: Array<{ id: number }>) => new Set(rows.map((r) => r.id))
  const tableChecks: Array<[string, Set<number>, Map<string, number>]> = [
    ['tasks', idSet(v6.prepare('SELECT id FROM tasks').all() as Array<{ id: number }>), maps.tasks],
    ['repos', idSet(v6.prepare('SELECT id FROM repos').all() as Array<{ id: number }>), maps.repos],
    [
      'agents',
      idSet(v6.prepare('SELECT id FROM agents').all() as Array<{ id: number }>),
      maps.agents,
    ],
    [
      'modelProviders',
      idSet(v6.prepare('SELECT id FROM modelProviders').all() as Array<{ id: number }>),
      maps.providers,
    ],
    [
      'credentials',
      idSet(v6.prepare('SELECT id FROM credentials').all() as Array<{ id: number }>),
      maps.credentials,
    ],
  ]
  let mappingOk = true
  for (const [table, actual, expected] of tableChecks) {
    const expectedIds = new Set(expected.values())
    const missing = [...expectedIds].filter((id) => !actual.has(id)).length
    const extra = [...actual].filter((id) => !expectedIds.has(id)).length
    if (missing !== 0 || extra !== 0) {
      mappingOk = false
      failures.push(`ID 映射不一致 ${table}: missing=${missing} extra=${extra}`)
    }
  }
  console.log(`ID 映射对账: ${mappingOk ? '一致' : '不一致'}`)

  // 数字引用抽查：每个 v6 任务的 repoId/agentIds 与映射重建结果一致
  let refMismatch = 0
  const v5Tasks = v5
    .prepare('SELECT id,repo_id,agent_ids,credential_ids FROM tasks')
    .all() as Array<{
    id: string
    repo_id: string
    agent_ids: string | null
    credential_ids: string | null
  }>
  for (const row of v5Tasks) {
    const newId = maps.tasks.get(row.id)
    if (newId === undefined) continue
    const v6Row = v6
      .prepare('SELECT repoId,agentIds,credentialIds FROM tasks WHERE id=?')
      .get(newId) as { repoId: number; agentIds: string; credentialIds: string } | undefined
    if (!v6Row) {
      refMismatch += 1
      continue
    }
    const expectRepo = maps.repos.get(row.repo_id)
    const expectAgents = (JSON.parse(row.agent_ids ?? '[]') as string[])
      .map((a) => maps.agents.get(a))
      .filter((v): v is number => v !== undefined)
    const expectCreds = (JSON.parse(row.credential_ids ?? '[]') as string[])
      .map((c) => maps.credentials.get(c))
      .filter((v): v is number => v !== undefined)
    if (
      v6Row.repoId !== expectRepo ||
      JSON.stringify(JSON.parse(v6Row.agentIds) as number[]) !== JSON.stringify(expectAgents) ||
      JSON.stringify(JSON.parse(v6Row.credentialIds) as number[]) !== JSON.stringify(expectCreds)
    )
      refMismatch += 1
  }
  console.log(
    `任务引用对账（repoId/agentIds/credentialIds）: ${v5Tasks.length} 个, 不一致 ${refMismatch}`,
  )
  if (refMismatch > 0) failures.push(`任务引用不一致 ${refMismatch} 个`)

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
    const newId = maps.tasks.get(id)
    if (newId === undefined) {
      mismatch += 1
      console.log(`MISMATCH ${id}: no mapped id`)
      continue
    }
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
        .get(newId) as {
        n: number
      }
    ).n
    const t5 = v5.prepare('SELECT title,status FROM tasks WHERE id=?').get(id) as {
      title: string
      status: string
    }
    const t6 = v6.prepare('SELECT title,status FROM tasks WHERE id=?').get(newId) as {
      title: string
      status: string
    }
    if (v5c !== v6c || t5.title !== t6.title || t5.status !== t6.status) {
      mismatch += 1
      console.log(
        `MISMATCH ${id}→${newId}: comments ${v5c}/${v6c} title ${t5.title}/${t6.title} status ${t5.status}/${t6.status}`,
      )
    }
  }
  console.log(`抽样任务对比: ${new Set(samples).size} 个, 不一致 ${mismatch}`)
  if (mismatch > 0) failures.push(`抽样任务不一致 ${mismatch} 个`)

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
  if (hashOk < refs.length)
    failures.push(`附件 sha256 不一致 ${refs.length - hashOk} 个（源缺失或内容不同）`)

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

  if (failures.length > 0) {
    console.error('验证失败：')
    for (const failure of failures) console.error(`  - ${failure}`)
    process.exit(1)
  }
}

main()
