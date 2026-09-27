/**
 * 存量 memoryPools 归属回填（任务 43677）。
 *
 * 迁移 0046 把所有存量池的 ownerUserId 占位为 bootstrap 超管（最早 active 超管）。
 * 本脚本只处理「当前 ownerUserId 仍等于 bootstrap」的池，按确定性顺序推导真正的 owner：
 *   1) 该池未软删 Agent 的 Computer owner 去重恰 1 -> 该 owner；
 *   2) 否则该池 memories.createdAgentId 对应 Agent 的 Computer owner（不因软删放弃）；
 *   3) 否则该池 memories.createdTaskId 对应 tasks.ownerUserId ?? createdByUserId；
 *   4) 仍 0 个（孤立）或 >1 个（冲突）-> 保持 bootstrap 并进清单。
 * derived != bootstrap 才写；用户池在其 Agent 全删后再次运行仍归该用户（幂等）。
 *
 * --map <path> 显式改派（可改派任意池），path 为 - 时从 stdin 读 JSON。
 * 默认 dry-run，--apply 才写。放 src/ 是为了进生产镜像（scripts/ 不参与 server 构建）。
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { and, sql as drizzleSql, eq, isNotNull, isNull } from 'drizzle-orm'
import { openDatabase, type ServerOrm } from './db/database.js'
import { agents, computers, memories, memoryPools, tasks, users } from './db/schema.js'

export interface MemoryPoolOwnerMapEntry {
  poolId: number
  ownerUserId: number
}
export interface MemoryPoolOwnerMap {
  pools: MemoryPoolOwnerMapEntry[]
}

export interface BackfillPoolRow {
  id: number
  ownerUserId: number
}
export interface BackfillOwnerRow {
  poolId: number
  ownerUserId: number
}

export interface MemoryPoolOwnerBackfillState {
  bootstrapUserId: number | null
  pools: BackfillPoolRow[]
  /** 步骤 1：未软删 Agent 的 Computer owner。 */
  agentOwners: BackfillOwnerRow[]
  /** 步骤 2：Memory.createdAgentId 对应 Agent 的 Computer owner（不滤软删）。 */
  memoryAgentOwners: BackfillOwnerRow[]
  /** 步骤 3：Memory.createdTaskId 对应 Task 的 owner ?? createdBy。 */
  memoryTaskOwners: BackfillOwnerRow[]
}

export type BackfillOwnerSource = 'agents' | 'memory-created-agent' | 'memory-created-task' | 'map'

export interface MemoryPoolOwnerChange {
  poolId: number
  fromUserId: number
  toUserId: number
  source: BackfillOwnerSource
}

export interface MemoryPoolOwnerPlan {
  summary: {
    pools: number
    reassigned: number
    unchanged: number
    unresolved: number
    conflicted: number
  }
  changes: MemoryPoolOwnerChange[]
  unresolvedPoolIds: number[]
  conflictPoolIds: number[]
}

function pickOwner(
  values: readonly number[],
): { owner: number } | { conflict: true } | { empty: true } {
  const set = new Set(values)
  if (set.size === 0) return { empty: true }
  if (set.size > 1) return { conflict: true }
  return { owner: [...set][0] as number }
}

function ownersFor(rows: readonly BackfillOwnerRow[], poolId: number): number[] {
  return rows.filter((row) => row.poolId === poolId).map((row) => row.ownerUserId)
}

/** 纯计划函数：输入当前状态与 map，输出确定性回填计划；不触库、不写库。 */
export function planMemoryPoolOwnerBackfill(
  state: MemoryPoolOwnerBackfillState,
  map: MemoryPoolOwnerMap,
): MemoryPoolOwnerPlan {
  const mapByPool = new Map<number, number>()
  for (const entry of map.pools) {
    if (mapByPool.has(entry.poolId)) throw new Error('map 中存在重复 poolId: ' + entry.poolId)
    mapByPool.set(entry.poolId, entry.ownerUserId)
  }
  const knownPoolIds = new Set(state.pools.map((pool) => pool.id))
  for (const entry of map.pools) {
    if (!knownPoolIds.has(entry.poolId))
      throw new Error('map 引用了不存在的 poolId: ' + entry.poolId)
  }

  const changes: MemoryPoolOwnerChange[] = []
  const unresolvedPoolIds: number[] = []
  const conflictPoolIds: number[] = []
  let unchanged = 0

  for (const pool of state.pools) {
    const mapped = mapByPool.get(pool.id)
    if (mapped !== undefined) {
      if (mapped !== pool.ownerUserId)
        changes.push({
          poolId: pool.id,
          fromUserId: pool.ownerUserId,
          toUserId: mapped,
          source: 'map',
        })
      else unchanged += 1
      continue
    }
    // 只处理仍处于迁移 bootstrap 占位的池；已归属用户的池绝不被改回超管。
    if (state.bootstrapUserId === null || pool.ownerUserId !== state.bootstrapUserId) {
      unchanged += 1
      continue
    }
    const byAgents = ownersFor(state.agentOwners, pool.id)
    const byMemoryAgent = ownersFor(state.memoryAgentOwners, pool.id)
    const byMemoryTask = ownersFor(state.memoryTaskOwners, pool.id)
    const picked =
      byAgents.length > 0
        ? pickOwner(byAgents)
        : byMemoryAgent.length > 0
          ? pickOwner(byMemoryAgent)
          : pickOwner(byMemoryTask)
    if ('conflict' in picked) {
      conflictPoolIds.push(pool.id)
      continue
    }
    if ('empty' in picked) {
      unresolvedPoolIds.push(pool.id)
      continue
    }
    const source: BackfillOwnerSource =
      byAgents.length > 0
        ? 'agents'
        : byMemoryAgent.length > 0
          ? 'memory-created-agent'
          : 'memory-created-task'
    if (picked.owner !== pool.ownerUserId)
      changes.push({
        poolId: pool.id,
        fromUserId: pool.ownerUserId,
        toUserId: picked.owner,
        source,
      })
    else unchanged += 1
  }

  changes.sort((a, b) => a.poolId - b.poolId)
  unresolvedPoolIds.sort((a, b) => a - b)
  conflictPoolIds.sort((a, b) => a - b)
  return {
    summary: {
      pools: state.pools.length,
      reassigned: changes.length,
      unchanged,
      unresolved: unresolvedPoolIds.length,
      conflicted: conflictPoolIds.length,
    },
    changes,
    unresolvedPoolIds,
    conflictPoolIds,
  }
}

export async function loadMemoryPoolOwnerBackfillState(
  orm: ServerOrm,
): Promise<MemoryPoolOwnerBackfillState> {
  const [bootstrap] = await orm
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.isSuperAdmin, true), eq(users.status, 'active')))
    .orderBy(users.id)
    .limit(1)
  const poolRows = await orm
    .select({ id: memoryPools.id, ownerUserId: memoryPools.ownerUserId })
    .from(memoryPools)
  const agentRows = await orm
    .select({ poolId: agents.memoryPoolId, ownerUserId: computers.ownerUserId })
    .from(agents)
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(and(isNull(agents.deletedAt), isNotNull(agents.memoryPoolId)))
  const memoryAgentRows = await orm
    .select({ poolId: memories.memoryPoolId, ownerUserId: computers.ownerUserId })
    .from(memories)
    .innerJoin(agents, eq(agents.id, memories.createdAgentId))
    .innerJoin(computers, eq(computers.id, agents.computerId))
    .where(isNotNull(memories.memoryPoolId))
  const memoryTaskRows = await orm
    .select({
      poolId: memories.memoryPoolId,
      ownerUserId: drizzleSql<
        number | null
      >`COALESCE(${tasks.ownerUserId}, ${tasks.createdByUserId})`,
    })
    .from(memories)
    .innerJoin(tasks, eq(tasks.id, memories.createdTaskId))
    .where(and(isNotNull(memories.memoryPoolId), isNotNull(memories.createdTaskId)))

  const clean = (
    rows: { poolId: number | null; ownerUserId: number | null }[],
  ): BackfillOwnerRow[] =>
    rows
      .filter(
        (row): row is { poolId: number; ownerUserId: number } =>
          row.poolId !== null && row.ownerUserId !== null,
      )
      .map((row) => ({ poolId: Number(row.poolId), ownerUserId: Number(row.ownerUserId) }))

  return {
    bootstrapUserId: bootstrap ? Number(bootstrap.id) : null,
    pools: poolRows.map((row) => ({ id: Number(row.id), ownerUserId: Number(row.ownerUserId) })),
    agentOwners: clean(agentRows),
    memoryAgentOwners: clean(memoryAgentRows),
    memoryTaskOwners: clean(memoryTaskRows),
  }
}

/** 单事务写入；条件带 fromUserId，重复执行/并发安全且幂等。 */
export async function applyMemoryPoolOwnerBackfill(
  orm: ServerOrm,
  plan: MemoryPoolOwnerPlan,
  at: number,
): Promise<void> {
  if (plan.changes.length === 0) return
  await orm.transaction(async (tx) => {
    for (const change of plan.changes) {
      await tx
        .update(memoryPools)
        .set({ ownerUserId: change.toUserId, updatedAt: at })
        .where(
          and(eq(memoryPools.id, change.poolId), eq(memoryPools.ownerUserId, change.fromUserId)),
        )
    }
  })
}

export function formatMemoryPoolOwnerBackfillReport(
  plan: MemoryPoolOwnerPlan,
  apply: boolean,
): string {
  const s = plan.summary
  const lines: string[] = []
  lines.push('backfill-memory-pool-owner ' + (apply ? 'APPLY' : 'DRY-RUN'))
  lines.push(
    'pools=' +
      s.pools +
      ' reassigned=' +
      s.reassigned +
      ' unchanged=' +
      s.unchanged +
      ' unresolved=' +
      s.unresolved +
      ' conflicted=' +
      s.conflicted,
  )
  if (plan.changes.length > 0) {
    const bySource: Record<string, number> = {}
    for (const change of plan.changes) bySource[change.source] = (bySource[change.source] ?? 0) + 1
    lines.push(
      'bySource: ' +
        Object.entries(bySource)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => key + '=' + value)
          .join(' '),
    )
    lines.push(
      'reassign(first 20): ' +
        plan.changes
          .slice(0, 20)
          .map((c) => c.poolId + '->' + c.toUserId + '(' + c.source + ')')
          .join(','),
    )
  }
  if (plan.unresolvedPoolIds.length > 0)
    lines.push('unresolvedPoolIds(first 20): ' + plan.unresolvedPoolIds.slice(0, 20).join(','))
  if (plan.conflictPoolIds.length > 0)
    lines.push('conflictPoolIds(first 20): ' + plan.conflictPoolIds.slice(0, 20).join(','))
  if (!apply) lines.push('(dry-run：未写入；加 --apply 执行；冲突/孤立池用 --map 改派)')
  return lines.join('\n')
}

export async function runBackfillMemoryPoolOwner(options: {
  orm: ServerOrm
  apply: boolean
  map?: MemoryPoolOwnerMap
  at?: number
  write?: (value: string) => void
}): Promise<MemoryPoolOwnerPlan> {
  const write = options.write ?? ((value: string) => process.stdout.write(value + '\n'))
  const state = await loadMemoryPoolOwnerBackfillState(options.orm)
  const plan = planMemoryPoolOwnerBackfill(state, options.map ?? { pools: [] })
  write(formatMemoryPoolOwnerBackfillReport(plan, options.apply))
  if (options.apply) await applyMemoryPoolOwnerBackfill(options.orm, plan, options.at ?? Date.now())
  return plan
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

export async function parseMemoryPoolOwnerMap(
  path: string | undefined,
  stdinReader: () => Promise<string> = readStdin,
): Promise<MemoryPoolOwnerMap> {
  if (!path) return { pools: [] }
  const raw = path === '-' ? await stdinReader() : await readFile(path, 'utf8')
  const parsed = JSON.parse(raw) as MemoryPoolOwnerMap
  if (!parsed || !Array.isArray(parsed.pools))
    throw new Error('map 格式错误：需要 { "pools": [{ "poolId": N, "ownerUserId": U }] }')
  for (const entry of parsed.pools) {
    if (!Number.isSafeInteger(entry.poolId) || entry.poolId <= 0)
      throw new Error('map 的 poolId 必须是正整数')
    if (!Number.isSafeInteger(entry.ownerUserId) || entry.ownerUserId <= 0)
      throw new Error('map 的 ownerUserId 必须是正整数')
  }
  return parsed
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const mapIndex = args.indexOf('--map')
  const mapPath = mapIndex >= 0 ? args[mapIndex + 1] : undefined
  const map = await parseMemoryPoolOwnerMap(mapPath)
  const database = await openDatabase()
  try {
    await runBackfillMemoryPoolOwner({ orm: database.orm, apply, map })
  } finally {
    await database.close()
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
