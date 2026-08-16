import type Database from 'better-sqlite3'
import { RpcError } from '../errors.js'

export const AGENT_MEMORY_CAPACITY_CHARS = 8_000

export type AgentMemoryMaintainer = 'human' | 'agent'
export type AgentMemoryStatus = 'active' | 'overflow' | 'forgotten'

export interface AgentMemory {
  id: number
  agent_id: number
  content: string
  maintained_by: AgentMemoryMaintainer
  created_task_id: number | null
  last_used_task_id: number | null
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

export interface AgentMemoryState {
  effective_context: { capacity_chars: number; used_chars: number }
  memories: AgentMemoryView[]
}

export interface AgentMemoryMutationState extends AgentMemoryState {
  affected_memory_ids: number[]
}

export interface AgentMemoryActor {
  author_type: 'human' | 'agent'
  author_id: number | null
  author_task_id: number | null
}

interface MutationInput {
  agentId: number
  actor: AgentMemoryActor
  includeForgotten?: boolean
  now?: number
}

export interface BuildAgentMemoryStateOptions {
  capacityChars?: number
  includeForgotten?: boolean
}

function unicodeLength(value: string): number {
  return Array.from(value).length
}

interface AgentMemoryDbRow {
  id: number
  agentId: number
  content: string
  maintainedBy: string
  createdTaskId: number | null
  lastUsedTaskId: number | null
  lastActivatedAt: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

function toAgentMemory(row: AgentMemoryDbRow): AgentMemory {
  if (row.maintainedBy !== 'human' && row.maintainedBy !== 'agent') {
    throw new Error(`未知 Memory maintained_by: ${row.maintainedBy}`)
  }
  return {
    id: row.id,
    agent_id: row.agentId,
    content: row.content,
    maintained_by: row.maintainedBy,
    created_task_id: row.createdTaskId,
    last_used_task_id: row.lastUsedTaskId,
    last_activated_at: row.lastActivatedAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    deleted_at: row.deletedAt,
  }
}

function assertAgentExists(db: Database.Database, agentId: number): void {
  if (!db.prepare('SELECT id FROM agents WHERE id=?').get(agentId)) {
    throw new RpcError('ObjectNotFound', `Agent ${agentId} 不存在`, {
      objectType: 'agent',
      objectId: agentId,
    })
  }
}

function assertAgentActor(db: Database.Database, agentId: number, actor: AgentMemoryActor): number {
  if (actor.author_type !== 'agent') {
    throw new RpcError('InvalidParams', '此操作只能由 Agent 执行')
  }
  if (actor.author_id !== agentId) {
    throw new RpcError('InvalidParams', 'Agent 身份不匹配')
  }
  if (!actor.author_task_id) {
    throw new RpcError('InvalidParams', 'Agent Memory 操作缺少 Task 上下文')
  }
  const task = db.prepare('SELECT agentIds FROM tasks WHERE id=?').get(actor.author_task_id) as
    | { agentIds: unknown }
    | undefined
  if (!task) {
    throw new RpcError('ObjectNotFound', `任务 ${actor.author_task_id} 不存在`, {
      objectType: 'task',
      objectId: actor.author_task_id,
    })
  }
  if (typeof task.agentIds !== 'string') {
    throw new Error(`任务 ${actor.author_task_id} 的 agent_ids 数据无效`)
  }
  const agentIds = JSON.parse(task.agentIds) as unknown
  if (
    !Array.isArray(agentIds) ||
    !agentIds.every((id) => Number.isSafeInteger(id) && Number(id) > 0)
  ) {
    throw new Error(`任务 ${actor.author_task_id} 的 agent_ids 数据无效`)
  }
  if (!agentIds.includes(agentId)) {
    throw new RpcError('InvalidParams', `Agent ${agentId} 不是 Task 当前成员`)
  }
  return actor.author_task_id
}

function validateActor(db: Database.Database, agentId: number, actor: AgentMemoryActor): void {
  if (actor.author_type === 'agent') assertAgentActor(db, agentId, actor)
}

function validateContent(content: string): void {
  if (content.trim().length === 0) throw new RpcError('InvalidParams', 'Memory 内容不能为空')
}

function validateIds(ids: readonly number[]): void {
  if (ids.length === 0) throw new RpcError('InvalidParams', 'Memory ID 不能为空')
  if (new Set(ids).size !== ids.length) {
    throw new RpcError('InvalidParams', 'Memory ID 不能重复')
  }
}

function readState(
  db: Database.Database,
  agentId: number,
  includeForgotten = false,
): AgentMemoryState {
  const rows = db
    .prepare('SELECT * FROM agentMemories WHERE agentId=?')
    .all(agentId) as AgentMemoryDbRow[]
  return buildAgentMemoryState(rows.map(toAgentMemory), { includeForgotten })
}

function mutationState(
  db: Database.Database,
  agentId: number,
  affectedMemoryIds: number[],
  includeForgotten = false,
): AgentMemoryMutationState {
  return { affected_memory_ids: affectedMemoryIds, ...readState(db, agentId, includeForgotten) }
}

function loadTargetMemories(
  db: Database.Database,
  agentId: number,
  ids: readonly number[],
): AgentMemoryDbRow[] {
  validateIds(ids)
  const rows = db
    .prepare(
      `SELECT * FROM agentMemories WHERE agentId=? AND id IN (${ids.map(() => '?').join(',')})`,
    )
    .all(agentId, ...ids) as AgentMemoryDbRow[]
  if (rows.length !== ids.length) {
    throw new RpcError('InvalidParams', '部分 Memory 不存在或不属于该 Agent')
  }
  const byId = new Map(rows.map((row) => [row.id, row]))
  return ids.map((id) => {
    const row = byId.get(id)
    if (!row) throw new Error(`Memory ${id} 查询结果缺失`)
    return row
  })
}

function assertHumanActor(actor: AgentMemoryActor): void {
  if (actor.author_type !== 'human') {
    throw new RpcError('InvalidParams', '此操作只能由 Human 执行')
  }
}

export function listAgentMemoryState(
  db: Database.Database,
  agentId: number,
  options: { includeForgotten?: boolean } = {},
): AgentMemoryState {
  assertAgentExists(db, agentId)
  return readState(db, agentId, options.includeForgotten)
}

/** Session 启动时读取 Agent 当前 Memory，并编译为所有 Runtime 共用的最小 XML。 */
export function getEffectiveAgentMemory(db: Database.Database, agentId: number): string {
  return renderEffectiveAgentMemory(listAgentMemoryState(db, agentId).memories)
}

export function addAgentMemories(
  db: Database.Database,
  input: MutationInput & { contents: string[] },
): AgentMemoryMutationState {
  if (input.contents.length === 0) {
    throw new RpcError('InvalidParams', '至少需要一条 Memory 内容')
  }
  for (const content of input.contents) validateContent(content)

  return db.transaction(() => {
    assertAgentExists(db, input.agentId)
    validateActor(db, input.agentId, input.actor)
    const now = input.now ?? Date.now()
    const maintainedBy = input.actor.author_type
    const createdTaskId = input.actor.author_type === 'agent' ? input.actor.author_task_id : null
    const statement = db.prepare(
      `INSERT INTO agentMemories(agentId,content,maintainedBy,createdTaskId,lastUsedTaskId,lastActivatedAt,createdAt,updatedAt,deletedAt)
       VALUES(?,?,?,?,NULL,?,?,?,NULL)`,
    )
    const inserted = input.contents.map((content) =>
      Number(
        statement.run(input.agentId, content, maintainedBy, createdTaskId, now, now, now)
          .lastInsertRowid,
      ),
    )
    return mutationState(db, input.agentId, inserted, input.includeForgotten)
  })()
}

export function reinforceAgentMemories(
  db: Database.Database,
  input: MutationInput & { ids: number[] },
): AgentMemoryMutationState {
  return db.transaction(() => {
    assertAgentExists(db, input.agentId)
    const taskId = assertAgentActor(db, input.agentId, input.actor)
    const rows = loadTargetMemories(db, input.agentId, input.ids)
    if (rows.some((row) => row.deletedAt !== null)) {
      throw new RpcError('InvalidParams', '已忘记的 Memory 不能 reinforce')
    }
    const affectedIds = rows.filter((row) => row.lastUsedTaskId !== taskId).map((row) => row.id)
    if (affectedIds.length > 0) {
      const now = input.now ?? Date.now()
      db.prepare(
        `UPDATE agentMemories SET lastUsedTaskId=?,lastActivatedAt=?,updatedAt=?
         WHERE id IN (${affectedIds.map(() => '?').join(',')})`,
      ).run(taskId, now, now, ...affectedIds)
    }
    return mutationState(db, input.agentId, affectedIds, input.includeForgotten)
  })()
}

export function editAgentMemory(
  db: Database.Database,
  input: MutationInput & { id: number; content: string },
): AgentMemoryMutationState {
  validateContent(input.content)
  return db.transaction(() => {
    assertAgentExists(db, input.agentId)
    validateActor(db, input.agentId, input.actor)
    const row = loadTargetMemories(db, input.agentId, [input.id])[0]
    if (!row) throw new Error(`Memory ${input.id} 查询结果缺失`)
    if (row.deletedAt !== null) throw new RpcError('InvalidParams', '已忘记的 Memory 不能编辑')
    if (input.actor.author_type === 'agent' && row.maintainedBy === 'human') {
      throw new RpcError('InvalidParams', 'Human 管理的 Memory 不能由 Agent 编辑')
    }
    const now = input.now ?? Date.now()
    db.prepare(
      `UPDATE agentMemories SET content=?,maintainedBy=?,lastUsedTaskId=NULL,lastActivatedAt=?,updatedAt=? WHERE id=?`,
    ).run(input.content, input.actor.author_type, now, now, input.id)
    return mutationState(db, input.agentId, [input.id], input.includeForgotten)
  })()
}

export function forgetAgentMemories(
  db: Database.Database,
  input: MutationInput & { ids: number[] },
): AgentMemoryMutationState {
  return db.transaction(() => {
    assertAgentExists(db, input.agentId)
    validateActor(db, input.agentId, input.actor)
    const rows = loadTargetMemories(db, input.agentId, input.ids)
    if (rows.some((row) => row.deletedAt !== null)) {
      throw new RpcError('InvalidParams', '部分 Memory 已被忘记')
    }
    if (input.actor.author_type === 'agent' && rows.some((row) => row.maintainedBy === 'human')) {
      throw new RpcError('InvalidParams', 'Human 管理的 Memory 不能由 Agent 忘记')
    }
    const now = input.now ?? Date.now()
    db.prepare(
      `UPDATE agentMemories SET deletedAt=?,updatedAt=? WHERE id IN (${input.ids.map(() => '?').join(',')})`,
    ).run(now, now, ...input.ids)
    return mutationState(db, input.agentId, input.ids, input.includeForgotten)
  })()
}

export function restoreAgentMemories(
  db: Database.Database,
  input: MutationInput & { ids: number[] },
): AgentMemoryMutationState {
  return db.transaction(() => {
    assertAgentExists(db, input.agentId)
    assertHumanActor(input.actor)
    const rows = loadTargetMemories(db, input.agentId, input.ids)
    if (rows.some((row) => row.deletedAt === null)) {
      throw new RpcError('InvalidParams', '部分 Memory 尚未被忘记')
    }
    const now = input.now ?? Date.now()
    db.prepare(
      `UPDATE agentMemories SET deletedAt=NULL,lastActivatedAt=?,updatedAt=? WHERE id IN (${input.ids.map(() => '?').join(',')})`,
    ).run(now, now, ...input.ids)
    return mutationState(db, input.agentId, input.ids, input.includeForgotten)
  })()
}

export function purgeAgentMemories(
  db: Database.Database,
  input: MutationInput & { ids: number[] },
): AgentMemoryMutationState {
  return db.transaction(() => {
    assertAgentExists(db, input.agentId)
    assertHumanActor(input.actor)
    const rows = loadTargetMemories(db, input.agentId, input.ids)
    if (rows.some((row) => row.deletedAt === null)) {
      throw new RpcError('InvalidParams', '只能永久删除已忘记的 Memory')
    }
    db.prepare(`DELETE FROM agentMemories WHERE id IN (${input.ids.map(() => '?').join(',')})`).run(
      ...input.ids,
    )
    return mutationState(db, input.agentId, input.ids, input.includeForgotten)
  })()
}

export function buildAgentMemoryState(
  memories: readonly AgentMemory[],
  options: BuildAgentMemoryStateOptions = {},
): AgentMemoryState {
  const capacityChars = options.capacityChars ?? AGENT_MEMORY_CAPACITY_CHARS
  const current = memories
    .filter((memory) => memory.deleted_at === null)
    .sort((left, right) => right.last_activated_at - left.last_activated_at || right.id - left.id)

  let remaining = capacityChars
  let usedChars = 0
  const currentViews = current.map<AgentMemoryView>((memory, index) => {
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

  const forgottenViews = options.includeForgotten
    ? memories
        .filter((memory) => memory.deleted_at !== null)
        .sort(
          (left, right) => (right.deleted_at ?? 0) - (left.deleted_at ?? 0) || right.id - left.id,
        )
        .map<AgentMemoryView>((memory) => ({
          ...memory,
          status: 'forgotten',
          rank: null,
          content_chars: unicodeLength(memory.content),
        }))
    : []

  return {
    effective_context: { capacity_chars: capacityChars, used_chars: usedChars },
    memories: [...currentViews, ...forgottenViews],
  }
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      case "'":
        return '&apos;'
      default:
        return character
    }
  })
}

export function renderEffectiveAgentMemory(memories: readonly AgentMemoryView[]): string {
  const active = memories
    .filter((memory) => memory.status === 'active')
    .sort((left, right) => left.id - right.id)
  if (active.length === 0) return ''

  const rendered = active.map((memory) => {
    const content = escapeXml(memory.content)
      .split('\n')
      .map((line) => `    ${line}`)
      .join('\n')
    return `  <memory id="${memory.id}" maintained_by="${memory.maintained_by}">\n${content}\n  </memory>`
  })
  return `<agent_memory>\n${rendered.join('\n')}\n</agent_memory>`
}
