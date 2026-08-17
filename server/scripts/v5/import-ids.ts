/**
 * v5 → v6 导入的数字 ID 映射构建。
 *
 * 分配规则（Boss 拍板，提案 #518 §3.1）：
 * - 已删除对象占小 ID 段：补桩 repo 按 slug 排序 1..N；死事件 author 按 slug 排序 1..M；
 * - 现存实体顺延：repos 按 (created_at,id)，agents 按 (created_at,id)（external runtime 丢弃）；
 * - providers / credentials 按 (created_at,id) 1..N；
 * - task id = repo 数字 ID × 1000 + num（num ∈ [1,999]，stride 拼接无碰撞可反解）；
 * - session 按 (created_at,id) 排序仅对将导入的行分配（死 agent/死 task 行不占号）。
 *
 * 相同源数据重复导入得到相同映射（确定性），映射表查不到的值由调用方按死引用规则处理。
 */

import type Database from 'better-sqlite3'

export interface V5IdMaps {
  /** v5 model_provider slug → v6 数字 id */
  providers: Map<string, number>
  /** v5 credential slug → v6 数字 id */
  credentials: Map<string, number>
  /** v5 repo slug（含补桩）→ v6 数字 id */
  repos: Map<string, number>
  /** v5 现存 agent slug（不含 external）→ v6 数字 id */
  agents: Map<string, number>
  /** v5 死事件 author slug → 墓碑小 ID（agents 表无对应行） */
  deadAuthors: Map<string, number>
  /** v5 task id（repo_num）→ v6 数字 id */
  tasks: Map<string, number>
  /** v5 session uuid → v6 数字 id（仅将导入的行） */
  sessions: Map<string, number>
}

export interface V5IdAssignment {
  maps: V5IdMaps
  /** 补桩 repo slug（按 slug 排序，已分配 1..N） */
  stubRepos: string[]
  /** 死 author slug（按 slug 排序，已分配 1..M） */
  deadAuthorSlugs: string[]
}

type Row = Record<string, unknown>

function str(value: unknown): string {
  return String(value)
}

/** 迁移 SQL 中的 TASK_ID_STRIDE；task id = repoId × stride + num。 */
export const TASK_ID_STRIDE = 1000

function assignSequential(
  rows: Array<Record<string, unknown>>,
  idOf: (row: Record<string, unknown>) => string,
  start: number,
  target: Map<string, number>,
): number {
  let next = start
  for (const row of rows) {
    target.set(idOf(row), next)
    next += 1
  }
  return next
}

/** 补桩 repo：任务引用但 repo 行已删，按 slug 排序占 repo ID 小段。 */
export function findStubRepoIds(source: Database.Database): string[] {
  return (
    source
      .prepare(
        'SELECT DISTINCT repo_id AS id FROM tasks WHERE repo_id NOT IN (SELECT id FROM repos) ORDER BY repo_id',
      )
      .all() as Array<{ id: string }>
  ).map((row) => row.id)
}

/** 死事件 author：agent 事件的 author 不在导入 agent 集合（external 一并视为已删除）。 */
function findDeadAuthorIds(source: Database.Database): string[] {
  return (
    source
      .prepare(
        `SELECT DISTINCT author_id AS id FROM task_events
         WHERE author_type='agent' AND author_id IS NOT NULL AND author_id != ''
           AND author_id NOT IN (SELECT id FROM agents WHERE runtime_type != 'external')
         ORDER BY author_id`,
      )
      .all() as Array<{ id: string }>
  ).map((row) => row.id)
}

/** task id = repoId × 1000 + num；num 越界或重复结果立即抛错，不静默截断。 */
function buildTaskIdMap(
  source: Database.Database,
  repoMap: Map<string, number>,
): Map<string, number> {
  const tasks = new Map<string, number>()
  for (const row of source
    .prepare('SELECT id,repo_id,num FROM tasks ORDER BY repo_id,num')
    .iterate() as Iterable<Row>) {
    const repoId = repoMap.get(str(row.repo_id))
    if (repoId === undefined) throw new Error(`Task ${str(row.id)} references unmapped repo`)
    const num = Number(row.num)
    if (!Number.isInteger(num) || num < 1 || num >= TASK_ID_STRIDE)
      throw new Error(`Task ${str(row.id)} num ${num} out of range [1,${TASK_ID_STRIDE - 1}]`)
    const newId = repoId * TASK_ID_STRIDE + num
    if (tasks.has(str(row.id))) throw new Error(`Duplicate v5 task id: ${str(row.id)}`)
    tasks.set(str(row.id), newId)
  }
  return tasks
}

export function buildV5IdMaps(source: Database.Database): V5IdAssignment {
  // repos：补桩占小段，现存顺延
  const stubRepos = findStubRepoIds(source)
  const repos = new Map<string, number>()
  let next = assignSequential(
    stubRepos.map((id) => ({ id })),
    (row) => str(row.id),
    1,
    repos,
  )
  next = assignSequential(
    source.prepare('SELECT id,created_at FROM repos ORDER BY created_at,id').all() as Array<
      Record<string, unknown>
    >,
    (row) => str(row.id),
    next,
    repos,
  )

  // agents：死 author 墓碑占小段，现存顺延（external 丢弃）
  const deadAuthorSlugs = findDeadAuthorIds(source)
  const deadAuthors = new Map<string, number>()
  const agents = new Map<string, number>()
  next = assignSequential(
    deadAuthorSlugs.map((id) => ({ id })),
    (row) => str(row.id),
    1,
    deadAuthors,
  )
  next = assignSequential(
    source
      .prepare(
        "SELECT id,created_at FROM agents WHERE runtime_type != 'external' ORDER BY created_at,id",
      )
      .all() as Array<Record<string, unknown>>,
    (row) => str(row.id),
    next,
    agents,
  )

  // providers / credentials
  const providers = new Map<string, number>()
  assignSequential(
    source
      .prepare('SELECT id,created_at FROM model_providers ORDER BY created_at,id')
      .all() as Array<Record<string, unknown>>,
    (row) => str(row.id),
    1,
    providers,
  )
  const credentials = new Map<string, number>()
  assignSequential(
    source.prepare('SELECT id,created_at FROM credentials ORDER BY created_at,id').all() as Array<
      Record<string, unknown>
    >,
    (row) => str(row.id),
    1,
    credentials,
  )

  const tasks = buildTaskIdMap(source, repos)

  // sessions：仅对可导入行（task 与 agent 均可映射）按 (created_at,id) 分配
  const sessions = new Map<string, number>()
  for (const row of source
    .prepare(
      `SELECT s.id AS sid, s.task_id AS task_id, s.agent_id AS agent_id
       FROM sessions s ORDER BY s.created_at, s.id`,
    )
    .iterate() as Iterable<Row>) {
    if (!tasks.has(str(row.task_id))) continue
    if (!agents.has(str(row.agent_id))) continue
    sessions.set(str(row.sid), sessions.size + 1)
  }

  return {
    maps: { providers, credentials, repos, agents, deadAuthors, tasks, sessions },
    stubRepos,
    deadAuthorSlugs,
  }
}
