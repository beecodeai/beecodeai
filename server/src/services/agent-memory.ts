import type Database from 'better-sqlite3'
import { RpcError } from '../errors.js'

export const AGENT_MEMORY_CAPACITY_CHARS = 8_000
export type MemoryScope = 'agent' | 'repo'
export type AgentMemoryMaintainer = 'human' | 'agent'
export type AgentMemoryStatus = 'active' | 'overflow' | 'forgotten'

export interface AgentMemory {
  id: number
  scope: MemoryScope
  agent_id: number | null
  repo_id: number | null
  content: string
  maintained_by: AgentMemoryMaintainer
  created_task_id: number | null
  created_agent_id: number | null
  last_used_task_id: number | null
  used_task_count: number
  last_activated_at: number
  created_at: number
  updated_at: number
  deleted_at: number | null
}
export interface AgentMemoryView extends AgentMemory {
  status: AgentMemoryStatus
  rank: number | null
  content_chars: number
}
export interface MemoryEffectiveContext {
  capacity_chars: number
  used_chars: number
}
export interface AgentMemoryState {
  effective_contexts: Partial<Record<MemoryScope, MemoryEffectiveContext>>
  memories: AgentMemoryView[]
}
export interface AgentMemoryMutationResult {
  affected_memory_ids: number[]
}
export interface AgentMemoryActor {
  author_type: 'human' | 'agent'
  author_id: number | null
  author_task_id: number | null
}
export interface MemoryProjectionInput {
  actor: AgentMemoryActor
  scopes?: MemoryScope[]
  agentId?: number
  repoId?: number
  includeForgotten?: boolean
}
interface MutationInput {
  actor: AgentMemoryActor
  agentId?: number
  repoId?: number
  now?: number
}
interface MemoryDbRow {
  id: number
  scope: string
  agentId: number | null
  repoId: number | null
  content: string
  maintainedBy: string
  createdTaskId: number | null
  createdAgentId: number | null
  lastUsedTaskId: number | null
  usedTaskCount: number
  lastActivatedAt: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}
interface AgentTaskContext {
  taskId: number
  repoId: number
  agentId: number
}

function unicodeLength(value: string): number {
  return Array.from(value).length
}
function assertExists(db: Database.Database, table: 'agents' | 'repos', id: number): void {
  if (db.prepare(`SELECT id FROM ${table} WHERE id=?`).get(id)) return
  const objectType = table === 'agents' ? 'agent' : 'repo'
  throw new RpcError(
    'ObjectNotFound',
    `${objectType === 'agent' ? 'Agent' : 'Repo'} ${id} 不存在`,
    {
      objectType,
      objectId: id,
    },
  )
}
function parseTaskAgentIds(taskId: number, value: unknown): number[] {
  if (typeof value !== 'string') throw new Error(`任务 ${taskId} 的 agent_ids 数据无效`)
  const parsed = JSON.parse(value) as unknown
  if (!Array.isArray(parsed) || !parsed.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new Error(`任务 ${taskId} 的 agent_ids 数据无效`)
  }
  return parsed
}
function agentTaskContext(
  db: Database.Database,
  actor: AgentMemoryActor,
  required: boolean,
): AgentTaskContext | null {
  if (actor.author_type !== 'agent') {
    if (required) throw new RpcError('InvalidParams', '此操作只能由 Agent 执行')
    return null
  }
  if (!actor.author_id) throw new RpcError('InvalidParams', 'Agent 操作缺少 authorId')
  assertExists(db, 'agents', actor.author_id)
  if (!actor.author_task_id) {
    if (required) throw new RpcError('InvalidParams', 'Agent Memory 操作缺少 Task 上下文')
    return null
  }
  const task = db
    .prepare('SELECT repoId,agentIds FROM tasks WHERE id=?')
    .get(actor.author_task_id) as { repoId: number; agentIds: unknown } | undefined
  if (!task) {
    throw new RpcError('ObjectNotFound', `任务 ${actor.author_task_id} 不存在`, {
      objectType: 'task',
      objectId: actor.author_task_id,
    })
  }
  if (!parseTaskAgentIds(actor.author_task_id, task.agentIds).includes(actor.author_id)) {
    throw new RpcError('InvalidParams', `Agent ${actor.author_id} 不是 Task 当前成员`)
  }
  return { taskId: actor.author_task_id, repoId: task.repoId, agentId: actor.author_id }
}
function validateContent(content: string): void {
  if (content.trim().length === 0) throw new RpcError('InvalidParams', 'Memory 内容不能为空')
}
function validateIds(ids: readonly number[]): void {
  if (ids.length === 0) throw new RpcError('InvalidParams', 'Memory ID 不能为空')
  if (new Set(ids).size !== ids.length) throw new RpcError('InvalidParams', 'Memory ID 不能重复')
}
function toMemory(row: MemoryDbRow): AgentMemory {
  if (row.scope !== 'agent' && row.scope !== 'repo')
    throw new Error(`未知 Memory scope: ${row.scope}`)
  if (row.maintainedBy !== 'human' && row.maintainedBy !== 'agent') {
    throw new Error(`未知 Memory maintained_by: ${row.maintainedBy}`)
  }
  const validOwner =
    row.scope === 'agent'
      ? row.agentId !== null && row.repoId === null
      : row.repoId !== null && row.agentId === null
  if (!validOwner) throw new Error(`Memory ${row.id} 的 scope 与 owner 不一致`)
  return {
    id: row.id,
    scope: row.scope,
    agent_id: row.agentId,
    repo_id: row.repoId,
    content: row.content,
    maintained_by: row.maintainedBy,
    created_task_id: row.createdTaskId,
    created_agent_id: row.createdAgentId,
    last_used_task_id: row.lastUsedTaskId,
    used_task_count: row.usedTaskCount,
    last_activated_at: row.lastActivatedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    deleted_at: row.deletedAt,
  }
}
function loadByIds(db: Database.Database, ids: readonly number[]): MemoryDbRow[] {
  validateIds(ids)
  const rows = db
    .prepare(`SELECT * FROM memories WHERE id IN (${ids.map(() => '?').join(',')})`)
    .all(...ids) as MemoryDbRow[]
  if (rows.length !== ids.length) throw new RpcError('InvalidParams', '部分 Memory 不存在')
  const byId = new Map(rows.map((row) => [row.id, row]))
  return ids.map((id) => byId.get(id) as MemoryDbRow)
}
function selectedScopes(input: MemoryProjectionInput): MemoryScope[] {
  const scopes = input.scopes ?? (input.actor.author_type === 'agent' ? ['agent', 'repo'] : [])
  if (scopes.length === 0) throw new RpcError('InvalidParams', '至少选择一个 Memory scope')
  if (new Set(scopes).size !== scopes.length)
    throw new RpcError('InvalidParams', 'Memory scope 不能重复')
  return scopes
}
function projectionOwners(db: Database.Database, input: MemoryProjectionInput) {
  const scopes = selectedScopes(input)
  if (input.actor.author_type === 'human') {
    const usesAgent = scopes.includes('agent')
    const usesRepo = scopes.includes('repo')
    if (usesAgent !== (input.agentId !== undefined) || usesRepo !== (input.repoId !== undefined)) {
      throw new RpcError('InvalidParams', 'Human Memory 投影的 scope 与 owner 参数不匹配')
    }
    if (input.agentId !== undefined) assertExists(db, 'agents', input.agentId)
    if (input.repoId !== undefined) assertExists(db, 'repos', input.repoId)
    return { scopes, agentId: input.agentId, repoId: input.repoId }
  }
  if (!input.actor.author_id) throw new RpcError('InvalidParams', 'Agent Memory 读取缺少 authorId')
  if (input.agentId !== undefined)
    throw new RpcError('InvalidParams', 'Agent 不能自报 Agent Memory owner')
  const task = agentTaskContext(db, input.actor, false)
  let repoId = input.repoId
  if (scopes.includes('repo') && repoId === undefined) {
    if (!task) {
      if (input.scopes === undefined)
        return { scopes: ['agent'] as MemoryScope[], agentId: input.actor.author_id }
      throw new RpcError('InvalidParams', 'Repo Memory 读取缺少 repoId 或 Task 上下文')
    }
    repoId = task.repoId
  }
  if (!scopes.includes('repo') && repoId !== undefined)
    throw new RpcError('InvalidParams', '未选择 Repo scope 时不能传 repoId')
  if (repoId !== undefined) assertExists(db, 'repos', repoId)
  return { scopes, agentId: input.actor.author_id, repoId }
}
function readPool(db: Database.Database, scope: MemoryScope, ownerId: number) {
  const ownerColumn = scope === 'agent' ? 'agentId' : 'repoId'
  return (
    db
      .prepare(`SELECT * FROM memories WHERE scope=? AND ${ownerColumn}=?`)
      .all(scope, ownerId) as MemoryDbRow[]
  ).map(toMemory)
}
export function buildMemoryPoolState(
  memories: readonly AgentMemory[],
  includeForgotten = false,
): { context: MemoryEffectiveContext; memories: AgentMemoryView[] } {
  const current = memories
    .filter((memory) => memory.deleted_at === null)
    .sort((a, b) => b.last_activated_at - a.last_activated_at || b.id - a.id)
  let remaining = AGENT_MEMORY_CAPACITY_CHARS
  let usedChars = 0
  const views = current.map<AgentMemoryView>((memory, index) => {
    const contentChars = unicodeLength(memory.content)
    const fits = contentChars <= remaining
    if (fits) {
      remaining -= contentChars
      usedChars += contentChars
    }
    return {
      ...memory,
      status: fits ? 'active' : 'overflow',
      rank: index + 1,
      content_chars: contentChars,
    }
  })
  if (includeForgotten) {
    views.push(
      ...memories
        .filter((memory) => memory.deleted_at !== null)
        .sort((a, b) => (b.deleted_at ?? 0) - (a.deleted_at ?? 0) || b.id - a.id)
        .map((memory) => ({
          ...memory,
          status: 'forgotten' as const,
          rank: null,
          content_chars: unicodeLength(memory.content),
        })),
    )
  }
  return {
    context: { capacity_chars: AGENT_MEMORY_CAPACITY_CHARS, used_chars: usedChars },
    memories: views,
  }
}
export function listAgentMemoryState(
  db: Database.Database,
  input: MemoryProjectionInput,
): AgentMemoryState {
  const owners = projectionOwners(db, input)
  const state: AgentMemoryState = { effective_contexts: {}, memories: [] }
  for (const scope of owners.scopes) {
    const ownerId = scope === 'agent' ? owners.agentId : owners.repoId
    if (!ownerId) throw new Error(`Memory ${scope} owner 缺失`)
    const pool = buildMemoryPoolState(readPool(db, scope, ownerId), input.includeForgotten ?? false)
    state.effective_contexts[scope] = pool.context
    state.memories.push(...pool.memories)
  }
  return state
}
function mutationOwner(db: Database.Database, input: MutationInput, scope: MemoryScope) {
  if (input.actor.author_type === 'agent') {
    const task = agentTaskContext(db, input.actor, true) as AgentTaskContext
    if (input.agentId !== undefined || input.repoId !== undefined) {
      throw new RpcError('InvalidParams', 'Agent 写操作不能自报 Memory owner')
    }
    return scope === 'agent'
      ? { agentId: task.agentId, repoId: null, createdAgentId: null, task }
      : { agentId: null, repoId: task.repoId, createdAgentId: task.agentId, task }
  }
  if (scope === 'agent') {
    if (!input.agentId || input.repoId !== undefined)
      throw new RpcError('InvalidParams', 'Agent Memory 写入需要唯一 agentId owner')
    assertExists(db, 'agents', input.agentId)
    return { agentId: input.agentId, repoId: null, createdAgentId: null, task: null }
  }
  if (!input.repoId || input.agentId !== undefined)
    throw new RpcError('InvalidParams', 'Repo Memory 写入需要唯一 repoId owner')
  assertExists(db, 'repos', input.repoId)
  return { agentId: null, repoId: input.repoId, createdAgentId: null, task: null }
}
function authorizeRows(
  db: Database.Database,
  actor: AgentMemoryActor,
  rows: readonly MemoryDbRow[],
  action: 'maintain' | 'reinforce',
): AgentTaskContext | null {
  if (actor.author_type === 'human') return null
  const task = agentTaskContext(db, actor, true) as AgentTaskContext
  for (const row of rows) {
    const owned = row.scope === 'agent' ? row.agentId === task.agentId : row.repoId === task.repoId
    if (!owned) throw new RpcError('InvalidParams', '部分 Memory 不属于当前 Agent 或当前仓库')
    if (action === 'maintain' && row.maintainedBy === 'human') {
      throw new RpcError('InvalidParams', 'Human 管理的 Memory 不能由 Agent 修改或忘记')
    }
  }
  return task
}
export function addAgentMemories(
  db: Database.Database,
  input: MutationInput & { scope?: MemoryScope; contents: string[] },
): AgentMemoryMutationResult {
  if (input.contents.length === 0) throw new RpcError('InvalidParams', '至少需要一条 Memory 内容')
  for (const content of input.contents) validateContent(content)
  return db.transaction(() => {
    const scope = input.scope ?? 'agent'
    const owner = mutationOwner(db, input, scope)
    const now = input.now ?? Date.now()
    const statement = db.prepare(
      `INSERT INTO memories(scope,agentId,repoId,content,maintainedBy,createdTaskId,createdAgentId,lastUsedTaskId,usedTaskCount,lastActivatedAt,createdAt,updatedAt,deletedAt) VALUES(?,?,?,?,?,?,?,?,0,?,?,?,NULL)`,
    )
    const ids = input.contents.map((content) =>
      Number(
        statement.run(
          scope,
          owner.agentId,
          owner.repoId,
          content,
          input.actor.author_type,
          owner.task?.taskId ?? null,
          owner.createdAgentId,
          null,
          now,
          now,
          now,
        ).lastInsertRowid,
      ),
    )
    return { affected_memory_ids: ids }
  })()
}
export function reinforceAgentMemories(
  db: Database.Database,
  input: MutationInput & { ids: number[] },
): AgentMemoryMutationResult {
  return db.transaction(() => {
    const rows = loadByIds(db, input.ids)
    if (rows.some((row) => row.deletedAt !== null))
      throw new RpcError('InvalidParams', '已忘记的 Memory 不能 reinforce')
    const task = authorizeRows(db, input.actor, rows, 'reinforce')
    if (!task) throw new RpcError('InvalidParams', '此操作只能由 Agent 执行')
    const now = input.now ?? Date.now()
    const insert = db.prepare(
      'INSERT OR IGNORE INTO memoryReinforces(memoryId,taskId,createdAt) VALUES(?,?,?)',
    )
    const affected: number[] = []
    for (const row of rows) {
      if (insert.run(row.id, task.taskId, now).changes === 0) continue
      db.prepare(
        'UPDATE memories SET lastUsedTaskId=?,usedTaskCount=usedTaskCount+1,lastActivatedAt=?,updatedAt=? WHERE id=?',
      ).run(task.taskId, now, now, row.id)
      affected.push(row.id)
    }
    return { affected_memory_ids: affected }
  })()
}
export function editAgentMemory(
  db: Database.Database,
  input: MutationInput & { id: number; content?: string; scope?: MemoryScope },
): AgentMemoryMutationResult {
  if (input.content === undefined && input.scope === undefined)
    throw new RpcError('InvalidParams', 'content 与 scope 至少提供一个')
  if (input.content !== undefined) validateContent(input.content)
  return db.transaction(() => {
    const row = loadByIds(db, [input.id])[0]
    if (!row) throw new Error(`Memory ${input.id} 查询结果缺失`)
    if (row.deletedAt !== null) throw new RpcError('InvalidParams', '已忘记的 Memory 不能编辑')
    const task = authorizeRows(db, input.actor, [row], 'maintain')
    if (
      input.scope !== undefined &&
      input.scope !== row.scope &&
      input.actor.author_type !== 'agent'
    ) {
      throw new RpcError('InvalidParams', 'Human 不能跨层移动 Memory')
    }
    const now = input.now ?? Date.now()
    let scope = row.scope as MemoryScope
    let agentId = row.agentId
    let repoId = row.repoId
    let createdAgentId = row.createdAgentId
    if (input.scope !== undefined && input.scope !== row.scope) {
      if (!task) throw new Error('Agent Task context 缺失')
      scope = input.scope
      if (scope === 'agent') {
        agentId = task.agentId
        repoId = null
        createdAgentId = null
      } else {
        agentId = null
        repoId = task.repoId
        createdAgentId = task.agentId
      }
    }
    if (input.content === undefined) {
      db.prepare('UPDATE memories SET scope=?,agentId=?,repoId=?,createdAgentId=? WHERE id=?').run(
        scope,
        agentId,
        repoId,
        createdAgentId,
        input.id,
      )
    } else {
      db.prepare(
        `UPDATE memories SET scope=?,agentId=?,repoId=?,createdAgentId=?,content=?,maintainedBy=?,lastUsedTaskId=NULL,lastActivatedAt=?,updatedAt=? WHERE id=?`,
      ).run(
        scope,
        agentId,
        repoId,
        createdAgentId,
        input.content,
        input.actor.author_type,
        now,
        now,
        input.id,
      )
    }
    return { affected_memory_ids: [input.id] }
  })()
}
export function forgetAgentMemories(
  db: Database.Database,
  input: MutationInput & { ids: number[] },
): AgentMemoryMutationResult {
  return db.transaction(() => {
    const rows = loadByIds(db, input.ids)
    authorizeRows(db, input.actor, rows, 'maintain')
    if (rows.some((row) => row.deletedAt !== null))
      throw new RpcError('InvalidParams', '部分 Memory 已被忘记')
    const now = input.now ?? Date.now()
    db.prepare(
      `UPDATE memories SET deletedAt=?,updatedAt=? WHERE id IN (${input.ids.map(() => '?').join(',')})`,
    ).run(now, now, ...input.ids)
    return { affected_memory_ids: input.ids }
  })()
}
function assertHuman(actor: AgentMemoryActor): void {
  if (actor.author_type !== 'human') throw new RpcError('InvalidParams', '此操作只能由 Human 执行')
}
export function restoreAgentMemories(
  db: Database.Database,
  input: MutationInput & { ids: number[] },
): AgentMemoryMutationResult {
  return db.transaction(() => {
    assertHuman(input.actor)
    const rows = loadByIds(db, input.ids)
    if (rows.some((row) => row.deletedAt === null))
      throw new RpcError('InvalidParams', '部分 Memory 尚未被忘记')
    const now = input.now ?? Date.now()
    db.prepare(
      `UPDATE memories SET deletedAt=NULL,lastActivatedAt=?,updatedAt=? WHERE id IN (${input.ids.map(() => '?').join(',')})`,
    ).run(now, now, ...input.ids)
    return { affected_memory_ids: input.ids }
  })()
}
export function purgeAgentMemories(
  db: Database.Database,
  input: MutationInput & { ids: number[] },
): AgentMemoryMutationResult {
  return db.transaction(() => {
    assertHuman(input.actor)
    const rows = loadByIds(db, input.ids)
    if (rows.some((row) => row.deletedAt === null))
      throw new RpcError('InvalidParams', '只能永久删除已忘记的 Memory')
    const placeholders = input.ids.map(() => '?').join(',')
    db.prepare(`DELETE FROM memoryReinforces WHERE memoryId IN (${placeholders})`).run(...input.ids)
    db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...input.ids)
    return { affected_memory_ids: input.ids }
  })()
}
function escapeXml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[
        character
      ] as string,
  )
}
export function renderEffectiveAgentMemory(memories: readonly AgentMemoryView[]): string {
  const blocks: string[] = []
  for (const scope of ['agent', 'repo'] as const) {
    const active = memories
      .filter((memory) => memory.scope === scope && memory.status === 'active')
      .sort((a, b) => a.id - b.id)
    if (active.length === 0) continue
    const rendered = active.map((memory) => {
      const content = escapeXml(memory.content)
        .split('\n')
        .map((line) => `    ${line}`)
        .join('\n')
      return `  <memory id="${memory.id}" maintained_by="${memory.maintained_by}">\n${content}\n  </memory>`
    })
    blocks.push(`<agent_memory scope="${scope}">\n${rendered.join('\n')}\n</agent_memory>`)
  }
  return blocks.join('\n')
}
