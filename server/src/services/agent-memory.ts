import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { ATTACHMENT_REF_PATTERN } from '../attachment-ref.js'
import type { ServerOrm } from '../db/database.js'
import {
  agents,
  attachments,
  memories,
  memoryPools,
  memoryReinforces,
  repos,
  tasks,
} from '../db/schema.js'
import { RpcError } from '../errors.js'
import { extractMentions } from '../markdown-mentions.js'
import {
  assertMemoryPoolOwner,
  assertMemoryPoolOwnerAnyState,
  assertRepoMemoryRead,
  assertRepoMemoryWrite,
  assertRepoMemoryWriteAnyState,
  type MemoryActor,
} from '../memory-access.js'
import { estimateTokens } from './token-estimator.js'

export const AGENT_MEMORY_CAPACITY_TOKENS = 16_000
export type MemoryScope = 'agent' | 'repo'
export type AgentMemoryStatus = 'active' | 'overflow' | 'forgotten'
export const MEMORY_REINFORCE_NOTE_MAX_TOKENS = 24
export const MEMORY_REINFORCE_NOTES_INJECTED = 10
export const MEMORY_NAME_MAX_TOKENS = 20
export const MEMORY_CONTENT_MAX_TOKENS = 140

export interface MemoryReinforceNote {
  task_id: number
  note: string
  agent_id: number
  created_at: number
}

export interface AgentMemory {
  id: number
  scope: MemoryScope
  memory_pool_id: number | null
  repo_id: number | null
  name: string | null
  content: string
  version: number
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
  content_tokens: number
  reinforce_notes: MemoryReinforceNote[]
}
export interface MemoryEffectiveContext {
  capacity_tokens: number
  used_tokens: number
  total_tokens: number
}
export interface AgentMemoryState {
  effective_contexts: Partial<Record<MemoryScope, MemoryEffectiveContext>>
  memories: AgentMemoryView[]
}
export interface AgentMemoryMutationResult {
  affected_memory_ids: number[]
}
export interface AgentMemoryReinforceRecord {
  memory_id: number
  task_id: number
  agent_id: number
  note: string
  created_at: number
}
export interface AgentMemoryActor {
  author_type: 'human' | 'agent'
  author_id: number | null
  author_task_id: number | null
}
interface ProjectionOwnerInput {
  actor: AgentMemoryActor
  scopes?: MemoryScope[]
  memoryPoolId?: number
  repoId?: number
}
export interface MemoryProjectionInput extends ProjectionOwnerInput {
  /** 已认证的归属主体；RPC 路径必填。受信 session 注入用 listAgentMemoryStateForSession。 */
  access: MemoryActor
  includeForgotten?: boolean
}
/** daemon session 注入路径：不携带 access（受信内部）。 */
export type SessionProjectionInput = ProjectionOwnerInput & { includeForgotten?: boolean }
interface MutationInput {
  actor: AgentMemoryActor
  /** 已认证的归属主体；所有 RPC 写路径必填。 */
  access: MemoryActor
  memoryPoolId?: number
  repoId?: number
  now?: number
}
type MemoryDbRow = typeof memories.$inferSelect
type MemoryReinforceDbRow = typeof memoryReinforces.$inferSelect
type Transaction = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]
type Db = ServerOrm | Transaction
interface AgentTaskContext {
  taskId: number
  repoId: number
  agentId: number
  memoryPoolId: number | null
}

async function assertExists(
  db: Db,
  table: 'agents' | 'memoryPools' | 'repos',
  id: number,
  lock = false,
  allowDeleted = false,
): Promise<void> {
  let rows: { id: number }[]
  if (table === 'agents')
    rows = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, id), isNull(agents.deletedAt)))
      .limit(1)
  else if (table === 'memoryPools') {
    const query = db
      .select({ id: memoryPools.id })
      .from(memoryPools)
      .where(
        allowDeleted
          ? eq(memoryPools.id, id)
          : and(eq(memoryPools.id, id), sql`${memoryPools.deletedAt} IS NULL`),
      )
      .limit(1)
    rows = lock ? await query.for('update') : await query
  } else {
    const query = db
      .select({ id: repos.id })
      .from(repos)
      .where(allowDeleted ? eq(repos.id, id) : and(eq(repos.id, id), isNull(repos.deletedAt)))
      .limit(1)
    rows = lock ? await query.for('update') : await query
  }
  if (rows.length > 0) return
  const objectType = table === 'agents' ? 'agent' : table === 'memoryPools' ? 'memoryPool' : 'repo'
  throw new RpcError(
    'ObjectNotFound',
    `${objectType === 'agent' ? 'Agent' : objectType === 'memoryPool' ? 'Memory Pool' : 'Repo'} ${id} 不存在`,
    { objectType, objectId: id },
  )
}

function parseTaskAgentIds(taskId: number, value: unknown): number[] {
  if (!Array.isArray(value) || !value.every((id) => Number.isSafeInteger(id) && id > 0))
    throw new Error(`任务 ${taskId} 的 agent_ids 数据无效`)
  return value
}

async function agentTaskContext(
  db: Db,
  actor: AgentMemoryActor,
  required: boolean,
): Promise<AgentTaskContext | null> {
  if (actor.author_type !== 'agent') {
    if (required) throw new RpcError('InvalidParams', '此操作只能由 Agent 执行')
    return null
  }
  if (!actor.author_id) throw new RpcError('InvalidParams', 'Agent 操作缺少 authorId')
  const [agent] = await db
    .select({ memoryPoolId: agents.memoryPoolId })
    .from(agents)
    .where(and(eq(agents.id, actor.author_id), isNull(agents.deletedAt)))
    .limit(1)
  if (!agent)
    throw new RpcError('ObjectNotFound', `Agent ${actor.author_id} 不存在`, {
      objectType: 'agent',
      objectId: actor.author_id,
    })
  if (!actor.author_task_id) {
    if (required) throw new RpcError('InvalidParams', 'Agent Memory 操作缺少 Task 上下文')
    return null
  }
  const [task] = await db
    .select({ repoId: tasks.repoId, agentIds: tasks.agentIds })
    .from(tasks)
    .where(eq(tasks.id, actor.author_task_id))
    .limit(1)
  if (!task)
    throw new RpcError('ObjectNotFound', `任务 ${actor.author_task_id} 不存在`, {
      objectType: 'task',
      objectId: actor.author_task_id,
    })
  if (!parseTaskAgentIds(actor.author_task_id, task.agentIds).includes(actor.author_id))
    throw new RpcError('InvalidParams', `Agent ${actor.author_id} 不是 Task 当前成员`)
  return {
    taskId: actor.author_task_id,
    repoId: task.repoId,
    agentId: actor.author_id,
    memoryPoolId: agent.memoryPoolId,
  }
}

function validateContent(content: string): void {
  if (content.trim().length === 0) throw new RpcError('InvalidParams', 'Memory 内容不能为空')
  const tokens = estimateTokens(content)
  if (tokens > MEMORY_CONTENT_MAX_TOKENS)
    throw new RpcError(
      'InvalidParams',
      `Memory 正文不能超过 ${MEMORY_CONTENT_MAX_TOKENS} tokens（当前 ${tokens}）`,
    )
}
function validateName(name: string): void {
  if (name.trim().length === 0) throw new RpcError('InvalidParams', 'Memory name 不能为空')
  if (estimateTokens(name) > MEMORY_NAME_MAX_TOKENS)
    throw new RpcError('InvalidParams', `Memory name 不能超过 ${MEMORY_NAME_MAX_TOKENS} tokens`)
}
function validateReinforceNote(note: string): void {
  if (note.trim().length === 0) throw new RpcError('InvalidParams', 'Reinforce Note 不能为空')
  if (estimateTokens(note) > MEMORY_REINFORCE_NOTE_MAX_TOKENS)
    throw new RpcError(
      'InvalidParams',
      `Reinforce Note 不能超过 ${MEMORY_REINFORCE_NOTE_MAX_TOKENS} tokens`,
    )
}
function validateIds(ids: readonly number[]): void {
  if (ids.length === 0) throw new RpcError('InvalidParams', 'Memory ID 不能为空')
  if (new Set(ids).size !== ids.length) throw new RpcError('InvalidParams', 'Memory ID 不能重复')
}

const MEMORY_REFERENCE_SCOPE = 'Memory 里只能引用 Task、Repo、附件、Memory'

async function validateMemoryReferences(
  db: Db,
  values: readonly (string | undefined)[],
): Promise<void> {
  const texts = values.filter((value): value is string => value !== undefined)
  if (texts.length === 0) return
  const agentIds = new Set<number>()
  const taskIds = new Set<number>()
  const credentialIds = new Set<number>()
  const repoIds = new Set<number>()
  const memoryIds = new Set<number>()
  const attachmentRefs = new Set<string>()
  const workfileRefs = new Set<string>()
  const taskEventRefs = new Set<string>()
  const unknownMentionUrls = new Set<string>()
  for (const text of texts) {
    const mentions = extractMentions(text)
    for (const id of mentions.agentIds) agentIds.add(id)
    for (const id of mentions.taskIds) taskIds.add(id)
    for (const id of mentions.credentialIds) credentialIds.add(id)
    for (const id of mentions.repoIds) repoIds.add(id)
    for (const id of mentions.memoryIds) memoryIds.add(id)
    for (const ref of mentions.attachmentRefs) attachmentRefs.add(ref)
    for (const ref of mentions.workfileRefs) workfileRefs.add(ref)
    for (const ref of mentions.taskEventRefs) taskEventRefs.add(`${ref.taskId}/${ref.eventId}`)
    for (const url of mentions.unknownMentionUrls) unknownMentionUrls.add(url)
  }
  const problems: string[] = []
  for (const id of agentIds)
    problems.push(`mention://agent/${id} 不允许引用（${MEMORY_REFERENCE_SCOPE}）`)
  for (const id of credentialIds)
    problems.push(`mention://credential/${id} 不允许引用（${MEMORY_REFERENCE_SCOPE}）`)
  for (const ref of workfileRefs)
    problems.push(
      `mention://workfile/${ref} 不允许引用（workfile 是临时文件，${MEMORY_REFERENCE_SCOPE}）`,
    )
  for (const ref of taskEventRefs)
    problems.push(`mention://taskevent/${ref} 不允许引用（${MEMORY_REFERENCE_SCOPE}）`)
  for (const url of unknownMentionUrls)
    problems.push(`${url} 不是有效的 Memory 引用（${MEMORY_REFERENCE_SCOPE}）`)
  if (problems.length > 0)
    throw new RpcError('InvalidParams', `Memory 引用无效：${problems.join('；')}`)

  if (taskIds.size > 0) {
    const rows = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, [...taskIds]))
    const found = new Set(rows.map((row) => row.id))
    for (const id of taskIds)
      if (!found.has(id)) problems.push(`mention://task/${id} 对应的 Task 不存在`)
  }
  if (repoIds.size > 0) {
    const rows = await db
      .select({ id: repos.id })
      .from(repos)
      .where(and(inArray(repos.id, [...repoIds]), isNull(repos.deletedAt)))
    const found = new Set(rows.map((row) => row.id))
    for (const id of repoIds)
      if (!found.has(id)) problems.push(`mention://repo/${id} 对应的 Repo 不存在`)
  }
  if (memoryIds.size > 0) {
    const rows = await db
      .select({ id: memories.id, deletedAt: memories.deletedAt })
      .from(memories)
      .where(inArray(memories.id, [...memoryIds]))
    const byId = new Map(rows.map((row) => [row.id, row]))
    for (const id of memoryIds) {
      const row = byId.get(id)
      if (!row || row.deletedAt !== null)
        problems.push(`mention://memory/${id} 对应的 Memory 不存在或已忘记`)
    }
  }
  const refsByAttachmentId = new Map<string, string[]>()
  for (const ref of attachmentRefs) {
    const match = ATTACHMENT_REF_PATTERN.exec(ref)
    const attachmentId = match?.[2]
    if (!attachmentId) {
      problems.push(`mention://attachment/${ref} 引用格式无效`)
      continue
    }
    const refs = refsByAttachmentId.get(attachmentId) ?? []
    refs.push(ref)
    refsByAttachmentId.set(attachmentId, refs)
  }
  if (refsByAttachmentId.size > 0) {
    const rows = await db
      .select({ id: attachments.id })
      .from(attachments)
      .where(inArray(attachments.id, [...refsByAttachmentId.keys()]))
    const found = new Set(rows.map((row) => row.id))
    for (const [attachmentId, refs] of refsByAttachmentId)
      if (!found.has(attachmentId))
        for (const ref of refs) problems.push(`mention://attachment/${ref} 对应的附件不存在`)
  }
  if (problems.length > 0)
    throw new RpcError('InvalidParams', `Memory 引用无效：${problems.join('；')}`)
}
function toMemory(row: MemoryDbRow): AgentMemory {
  if (row.scope !== 'agent' && row.scope !== 'repo')
    throw new Error(`未知 Memory scope: ${row.scope}`)
  const validOwner =
    row.scope === 'agent'
      ? row.memoryPoolId !== null && row.repoId === null
      : row.repoId !== null && row.memoryPoolId === null
  if (!validOwner) throw new Error(`Memory ${row.id} 的 scope 与 owner 不一致`)
  return {
    id: row.id,
    scope: row.scope,
    memory_pool_id: row.memoryPoolId,
    repo_id: row.repoId,
    name: row.name,
    content: row.content,
    version: row.version,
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

async function loadByIds(
  db: Db,
  ids: readonly number[],
  options: { forUpdate?: boolean } = {},
): Promise<MemoryDbRow[]> {
  validateIds(ids)
  const query = db
    .select()
    .from(memories)
    .where(inArray(memories.id, [...ids]))
  const rows = options.forUpdate ? await query.for('update') : await query
  if (rows.length !== ids.length) throw new RpcError('InvalidParams', '部分 Memory 不存在')
  const byId = new Map(rows.map((row) => [row.id, row]))
  return ids.map((id) => byId.get(id) as MemoryDbRow)
}

/**
 * 逐条解析 Memory 当前归属（不限 owner 行是否软删）：agent scope -> 池 owner；repo scope -> canManageRepo。
 * 用于 revise/编辑源、reinforce 与批量 forget/restore/purge。
 */
async function assertMemoryRowAccess(db: Db, access: MemoryActor, row: MemoryDbRow): Promise<void> {
  const memory = toMemory(row)
  if (memory.scope === 'agent')
    await assertMemoryPoolOwnerAnyState(db, access, memory.memory_pool_id as number)
  else await assertRepoMemoryWriteAnyState(db, access, memory.repo_id as number)
}

async function assertMemoriesAccess(
  db: Db,
  access: MemoryActor,
  rows: readonly MemoryDbRow[],
): Promise<void> {
  for (const row of rows) await assertMemoryRowAccess(db, access, row)
}

function selectedScopes(input: ProjectionOwnerInput): MemoryScope[] {
  const scopes = input.scopes ?? (input.actor.author_type === 'agent' ? ['agent', 'repo'] : [])
  if (scopes.length === 0) throw new RpcError('InvalidParams', '至少选择一个 Memory scope')
  if (new Set(scopes).size !== scopes.length)
    throw new RpcError('InvalidParams', 'Memory scope 不能重复')
  return scopes
}

async function projectionOwners(db: Db, input: ProjectionOwnerInput) {
  const scopes = selectedScopes(input)
  if (input.actor.author_type === 'human') {
    const usesAgent = scopes.includes('agent')
    const usesRepo = scopes.includes('repo')
    if (
      usesAgent !== (input.memoryPoolId !== undefined) ||
      usesRepo !== (input.repoId !== undefined)
    )
      throw new RpcError('InvalidParams', 'Human Memory 投影的 scope 与 owner 参数不匹配')
    if (input.memoryPoolId !== undefined) await assertExists(db, 'memoryPools', input.memoryPoolId)
    if (input.repoId !== undefined) await assertExists(db, 'repos', input.repoId)
    return { scopes, memoryPoolId: input.memoryPoolId, repoId: input.repoId }
  }
  if (!input.actor.author_id) throw new RpcError('InvalidParams', 'Agent Memory 读取缺少 authorId')
  if (input.memoryPoolId !== undefined && !scopes.includes('agent'))
    throw new RpcError('InvalidParams', '选择 Repo scope 时不能传 memoryPoolId')
  const task = await agentTaskContext(db, input.actor, false)
  let repoId = input.repoId
  if (scopes.includes('repo') && repoId === undefined) {
    if (!task) {
      if (input.scopes === undefined && input.memoryPoolId === undefined) {
        const [agent] = await db
          .select({ memoryPoolId: agents.memoryPoolId })
          .from(agents)
          .where(and(eq(agents.id, input.actor.author_id), isNull(agents.deletedAt)))
          .limit(1)
        if (!agent) throw new RpcError('ObjectNotFound', 'Agent 不存在')
        return {
          scopes: ['agent'] as MemoryScope[],
          memoryPoolId: agent.memoryPoolId,
        }
      }
      throw new RpcError('InvalidParams', 'Repo Memory 读取缺少 repoId 或 Task 上下文')
    }
    repoId = task.repoId
  }
  if (!scopes.includes('repo') && repoId !== undefined)
    throw new RpcError('InvalidParams', '未选择 Repo scope 时不能传 repoId')
  if (repoId !== undefined) await assertExists(db, 'repos', repoId)
  // 显式 memoryPoolId 指定任意记忆池；未指定时用自己的绑定池。
  // undefined 表示 Agent 行不存在；null 表示 Agent 存在但尚未绑定记忆池（合法状态）
  let memoryPoolId: number | null | undefined = input.memoryPoolId
  if (memoryPoolId === undefined) {
    memoryPoolId = task
      ? task.memoryPoolId
      : (
          await db
            .select({ memoryPoolId: agents.memoryPoolId })
            .from(agents)
            .where(and(eq(agents.id, input.actor.author_id), isNull(agents.deletedAt)))
            .limit(1)
        )[0]?.memoryPoolId
    if (memoryPoolId === undefined) throw new RpcError('ObjectNotFound', 'Agent 不存在')
  } else {
    await assertExists(db, 'memoryPools', memoryPoolId)
  }
  return { scopes, memoryPoolId, repoId }
}

async function readPool(db: Db, scope: MemoryScope, ownerId: number) {
  const rows = await db
    .select()
    .from(memories)
    .where(
      scope === 'agent'
        ? and(eq(memories.scope, scope), eq(memories.memoryPoolId, ownerId))
        : and(eq(memories.scope, scope), eq(memories.repoId, ownerId)),
    )
  return rows.map(toMemory)
}

async function readRecentReinforceNotes(
  db: Db,
  memoryIds: readonly number[],
): Promise<Map<number, MemoryReinforceNote[]>> {
  const notesByMemoryId = new Map<number, MemoryReinforceNote[]>()
  if (memoryIds.length === 0) return notesByMemoryId
  const rows = await db
    .select({
      memoryId: memoryReinforces.memoryId,
      taskId: memoryReinforces.taskId,
      agentId: memoryReinforces.agentId,
      note: memoryReinforces.note,
      createdAt: memoryReinforces.createdAt,
    })
    .from(memoryReinforces)
    .where(
      and(
        inArray(memoryReinforces.memoryId, [...memoryIds]),
        isNotNull(memoryReinforces.agentId),
        isNotNull(memoryReinforces.note),
      ),
    )
    .orderBy(desc(memoryReinforces.createdAt), desc(memoryReinforces.taskId))
  for (const row of rows) {
    if (row.agentId === null || row.note === null) continue
    const notes = notesByMemoryId.get(row.memoryId) ?? []
    if (notes.length >= MEMORY_REINFORCE_NOTES_INJECTED) continue
    notes.push({
      task_id: row.taskId,
      note: row.note,
      agent_id: row.agentId,
      created_at: row.createdAt,
    })
    notesByMemoryId.set(row.memoryId, notes)
  }
  return notesByMemoryId
}

function memoryPayload(
  name: string | null,
  content: string,
  notes: readonly MemoryReinforceNote[],
): string {
  return [
    ...(name === null ? [] : [escapeXml(name)]),
    escapeXml(content),
    ...notes.map((note) => `<reinforce task="${note.task_id}">${escapeXml(note.note)}</reinforce>`),
  ].join('\n')
}

export function buildMemoryPoolState(
  memoryRows: readonly AgentMemory[],
  includeForgotten = false,
  notesByMemoryId: ReadonlyMap<number, readonly MemoryReinforceNote[]> = new Map(),
): { context: MemoryEffectiveContext; memories: AgentMemoryView[] } {
  const current = memoryRows
    .filter((memory) => memory.deleted_at === null)
    .sort((a, b) => b.last_activated_at - a.last_activated_at || b.id - a.id)
  let remaining = AGENT_MEMORY_CAPACITY_TOKENS
  let usedTokens = 0
  let totalTokens = 0
  const views = current.map<AgentMemoryView>((memory, index) => {
    const reinforceNotes = [...(notesByMemoryId.get(memory.id) ?? [])]
    const contentTokens = estimateTokens(memory.content)
    const payloadTokens = estimateTokens(memoryPayload(memory.name, memory.content, reinforceNotes))
    totalTokens += payloadTokens
    const fits = payloadTokens <= remaining
    if (fits) {
      remaining -= payloadTokens
      usedTokens += payloadTokens
    }
    return {
      ...memory,
      status: fits ? 'active' : 'overflow',
      rank: index + 1,
      content_tokens: contentTokens,
      reinforce_notes: reinforceNotes,
    }
  })
  if (includeForgotten)
    views.push(
      ...memoryRows
        .filter((memory) => memory.deleted_at !== null)
        .sort((a, b) => (b.deleted_at ?? 0) - (a.deleted_at ?? 0) || b.id - a.id)
        .map((memory) => ({
          ...memory,
          status: 'forgotten' as const,
          rank: null,
          content_tokens: estimateTokens(memory.content),
          reinforce_notes: [...(notesByMemoryId.get(memory.id) ?? [])],
        })),
    )
  return {
    context: {
      capacity_tokens: AGENT_MEMORY_CAPACITY_TOKENS,
      used_tokens: usedTokens,
      total_tokens: totalTokens,
    },
    memories: views,
  }
}

async function projectOwnersState(
  db: Db,
  owners: Awaited<ReturnType<typeof projectionOwners>>,
  includeForgotten: boolean,
): Promise<AgentMemoryState> {
  const state: AgentMemoryState = { effective_contexts: {}, memories: [] }
  for (const scope of owners.scopes) {
    const ownerId = scope === 'agent' ? owners.memoryPoolId : owners.repoId
    if (scope === 'agent' && !ownerId) {
      // Agent 未绑定记忆池：没有 Agent Memory 可读，返回空上下文（不报错）
      state.effective_contexts[scope] = {
        capacity_tokens: AGENT_MEMORY_CAPACITY_TOKENS,
        used_tokens: 0,
        total_tokens: 0,
      }
      continue
    }
    if (!ownerId) throw new Error(`Memory ${scope} owner 缺失`)
    const memories = await readPool(db, scope, ownerId)
    const pool = buildMemoryPoolState(
      memories,
      includeForgotten,
      await readRecentReinforceNotes(
        db,
        memories.map((memory) => memory.id),
      ),
    )
    state.effective_contexts[scope] = pool.context
    state.memories.push(...pool.memories)
  }
  return state
}

async function assertProjectionAccess(
  db: Db,
  access: MemoryActor,
  owners: Awaited<ReturnType<typeof projectionOwners>>,
): Promise<void> {
  for (const scope of owners.scopes) {
    if (scope === 'agent') {
      if (owners.memoryPoolId) await assertMemoryPoolOwner(db, access, owners.memoryPoolId)
    } else if (owners.repoId !== undefined) {
      await assertRepoMemoryRead(db, access, owners.repoId)
    }
  }
}

/** RPC memory/list：强制携带 access。 */
export async function listAgentMemoryState(
  db: ServerOrm,
  input: MemoryProjectionInput,
): Promise<AgentMemoryState> {
  const owners = await projectionOwners(db, input)
  await assertProjectionAccess(db, input.access, owners)
  return projectOwnersState(db, owners, input.includeForgotten ?? false)
}

/** daemon execution-context 注入：受信内部路径，不做 owner 判定。 */
export async function listAgentMemoryStateForSession(
  db: ServerOrm,
  input: SessionProjectionInput,
): Promise<AgentMemoryState> {
  const owners = await projectionOwners(db, input)
  return projectOwnersState(db, owners, input.includeForgotten ?? false)
}

async function mutationOwner(db: Db, input: MutationInput, scope: MemoryScope) {
  if (input.actor.author_type === 'agent') {
    const task = (await agentTaskContext(db, input.actor, true)) as AgentTaskContext
    if (scope === 'agent') {
      // Agent 层：显式 poolId 指定任意记忆池；未指定时用自己的绑定池
      if (input.repoId !== undefined)
        throw new RpcError('InvalidParams', '未选择 Repo scope 时不能传 repoId')
      const memoryPoolId = input.memoryPoolId ?? task.memoryPoolId
      if (memoryPoolId === null)
        throw new RpcError(
          'InvalidParams',
          '未绑定记忆池且未显式指定 memoryPoolId，不能写入 Agent Memory',
        )
      await assertMemoryPoolOwner(db, input.access, memoryPoolId)
      return {
        memoryPoolId,
        repoId: null,
        createdAgentId: null,
        task,
      }
    }
    if (input.memoryPoolId !== undefined)
      throw new RpcError('InvalidParams', '选择 Repo scope 时不能传 memoryPoolId')
    // Repo 层任意仓库：显式 repoId 优先，缺省落到当前 Task 的仓库
    const repoId = input.repoId ?? task.repoId
    await assertExists(db, 'repos', repoId)
    await assertRepoMemoryWrite(db, input.access, repoId)
    return {
      memoryPoolId: null,
      repoId,
      createdAgentId: task.agentId,
      task,
    }
  }
  if (scope === 'agent') {
    if (!input.memoryPoolId || input.repoId !== undefined)
      throw new RpcError('InvalidParams', 'Agent Memory 写入需要唯一 memoryPoolId owner')
    await assertMemoryPoolOwner(db, input.access, input.memoryPoolId)
    return {
      memoryPoolId: input.memoryPoolId,
      repoId: null,
      createdAgentId: null,
      task: null,
    }
  }
  if (!input.repoId || input.memoryPoolId !== undefined)
    throw new RpcError('InvalidParams', 'Repo Memory 写入需要唯一 repoId owner')
  await assertExists(db, 'repos', input.repoId)
  await assertRepoMemoryWrite(db, input.access, input.repoId)
  return {
    memoryPoolId: null,
    repoId: input.repoId,
    createdAgentId: null,
    task: null,
  }
}

async function authorizeAgentTask(
  db: Db,
  actor: AgentMemoryActor,
): Promise<AgentTaskContext | null> {
  if (actor.author_type === 'human') return null
  return (await agentTaskContext(db, actor, true)) as AgentTaskContext
}

function memoryItemData(row: MemoryDbRow) {
  return {
    id: row.id,
    scope: row.scope,
    memoryPoolId: row.memoryPoolId,
    repoId: row.repoId,
    name: row.name,
    content: row.content,
    version: row.version,
    createdTaskId: row.createdTaskId,
    createdAgentId: row.createdAgentId,
    lastUsedTaskId: row.lastUsedTaskId,
    usedTaskCount: row.usedTaskCount,
    lastActivatedAt: row.lastActivatedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  }
}

// 应用层同名去重：不建唯一索引（存量可能有同名），由调用方先锁定 owner 行串行化。
async function findActiveMemoryByName(
  db: Db,
  owner: { memoryPoolId: number | null; repoId: number | null },
  name: string,
  excludeId?: number,
): Promise<MemoryDbRow | undefined> {
  const ownerCondition =
    owner.memoryPoolId !== null
      ? and(eq(memories.scope, 'agent'), eq(memories.memoryPoolId, owner.memoryPoolId))
      : and(eq(memories.scope, 'repo'), eq(memories.repoId, owner.repoId as number))
  const conditions = [
    ownerCondition,
    isNull(memories.deletedAt),
    sql`lower(btrim(${memories.name})) = lower(btrim(${name}))`,
  ]
  if (excludeId !== undefined) conditions.push(sql`${memories.id} <> ${excludeId}`)
  const [row] = await db
    .select()
    .from(memories)
    .where(and(...conditions))
    .limit(1)
  return row
}

export async function addAgentMemories(
  db: ServerOrm,
  input: MutationInput & {
    scope: MemoryScope
    name: string
    contents: string[]
  },
): Promise<AgentMemoryMutationResult> {
  if (input.contents.length === 0) throw new RpcError('InvalidParams', '至少需要一条 Memory 内容')
  validateName(input.name)
  for (const content of input.contents) validateContent(content)
  return db.transaction(async (tx) => {
    const scope = input.scope
    const owner = await mutationOwner(tx, input, scope)
    // 锁定 owner 行，串行化同一 owner 的并发 add，使同名检查在锁后重读
    if (owner.memoryPoolId !== null) await assertExists(tx, 'memoryPools', owner.memoryPoolId, true)
    else if (owner.repoId !== null) await assertExists(tx, 'repos', owner.repoId, true)
    const existing = await findActiveMemoryByName(tx, owner, input.name)
    if (existing)
      throw new RpcError(
        'ObjectAlreadyExists',
        `同名 Memory 已存在（id=${existing.id}），请改用 memory edit 合并到已有条目`,
        { existing: memoryItemData(existing) },
      )
    await validateMemoryReferences(tx, [input.name, ...input.contents])
    const now = input.now ?? Date.now()
    const inserted = await tx
      .insert(memories)
      .values(
        input.contents.map((content) => ({
          scope,
          memoryPoolId: owner.memoryPoolId,
          repoId: owner.repoId,
          name: input.name,
          content,
          version: 1,
          createdTaskId: owner.task?.taskId ?? null,
          createdAgentId: owner.createdAgentId,
          lastUsedTaskId: null,
          usedTaskCount: 0,
          lastActivatedAt: now,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        })),
      )
      .returning({ id: memories.id })
    return { affected_memory_ids: inserted.map((row) => row.id) }
  })
}

function reinforceRecord(row: MemoryReinforceDbRow): AgentMemoryReinforceRecord | null {
  if (row.agentId === null || row.note === null) return null
  return {
    memory_id: row.memoryId,
    task_id: row.taskId,
    agent_id: row.agentId,
    note: row.note,
    created_at: row.createdAt,
  }
}

function reinforceConflict(row: MemoryReinforceDbRow): RpcError {
  return new RpcError('ObjectAlreadyExists', '当前 Task 已 reinforce 这条 Memory', {
    existing: {
      memoryId: row.memoryId,
      taskId: row.taskId,
      agentId: row.agentId,
      note: row.note,
      createdAt: row.createdAt,
    },
  })
}

export async function reinforceAgentMemory(
  db: ServerOrm,
  input: MutationInput & { id: number; note: string },
): Promise<AgentMemoryReinforceRecord> {
  validateReinforceNote(input.note)
  return db.transaction(async (tx) => {
    const [memory] = await loadByIds(tx, [input.id])
    if (!memory) throw new Error(`Memory ${input.id} 查询结果缺失`)
    if (memory.deletedAt !== null)
      throw new RpcError('InvalidParams', '已忘记的 Memory 不能 reinforce')
    await assertMemoryRowAccess(tx, input.access, memory)
    const task = await authorizeAgentTask(tx, input.actor)
    if (!task) throw new RpcError('InvalidParams', '此操作只能由 Agent 执行')
    await validateMemoryReferences(tx, [input.note])
    const now = input.now ?? Date.now()
    const [inserted] = await tx
      .insert(memoryReinforces)
      .values({
        memoryId: memory.id,
        taskId: task.taskId,
        agentId: task.agentId,
        note: input.note,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning()
    if (inserted) {
      await tx
        .update(memories)
        .set({
          lastUsedTaskId: task.taskId,
          usedTaskCount: sql`${memories.usedTaskCount} + 1`,
          lastActivatedAt: now,
          updatedAt: now,
        })
        .where(eq(memories.id, memory.id))
      const record = reinforceRecord(inserted)
      if (!record) throw new Error('新建 Memory reinforce 缺少 Note 或 Agent 归因')
      return record
    }
    const [existing] = await tx
      .select()
      .from(memoryReinforces)
      .where(
        and(eq(memoryReinforces.memoryId, memory.id), eq(memoryReinforces.taskId, task.taskId)),
      )
      .limit(1)
    if (!existing) throw new Error('Memory reinforce 冲突后记录缺失')
    const record = reinforceRecord(existing)
    if (record && record.note === input.note) return record
    throw reinforceConflict(existing)
  })
}

export async function editAgentMemory(
  db: ServerOrm,
  input: MutationInput & {
    id: number
    ifVersion: number
    name?: string
    content?: string
    scope?: MemoryScope
    repoId?: number
    memoryPoolId?: number
  },
): Promise<AgentMemoryMutationResult> {
  if (
    input.name === undefined &&
    input.content === undefined &&
    input.scope === undefined &&
    input.repoId === undefined &&
    input.memoryPoolId === undefined
  )
    throw new RpcError('InvalidParams', 'name、content、scope 与 owner 至少提供一个')
  if (!Number.isSafeInteger(input.ifVersion) || input.ifVersion <= 0)
    throw new RpcError(
      'InvalidParams',
      'memory edit 需要 ifVersion：先运行 beecodeai memory list 取 version',
    )
  if (input.name !== undefined) validateName(input.name)
  if (input.content !== undefined) validateContent(input.content)
  return db.transaction(async (tx) => {
    // 先无锁读取当前 owner，用于按目标 owner 加锁；name/owner/deletedAt 变化都会 bump version，
    // 后续行锁上的 OCC 会兜住这里与加锁之间的竞态。
    const [pre] = await loadByIds(tx, [input.id])
    if (!pre) throw new Error(`Memory ${input.id} 查询结果缺失`)
    if (pre.deletedAt !== null) throw new RpcError('InvalidParams', '已忘记的 Memory 不能编辑')
    const task = await authorizeAgentTask(tx, input.actor)
    const isAgent = input.actor.author_type === 'agent'
    const agentTask = isAgent ? (task as AgentTaskContext) : null
    const preTargetScope = input.scope ?? (pre.scope as MemoryScope)
    if (input.repoId !== undefined && preTargetScope !== 'repo')
      throw new RpcError('InvalidParams', '未选择 Repo scope 时不能传 repoId')
    if (input.memoryPoolId !== undefined && preTargetScope !== 'agent')
      throw new RpcError('InvalidParams', '选择 Repo scope 时不能传 memoryPoolId')
    const preOwnerChanged =
      (preTargetScope === 'repo' && input.repoId !== undefined && input.repoId !== pre.repoId) ||
      (preTargetScope === 'agent' &&
        input.memoryPoolId !== undefined &&
        input.memoryPoolId !== pre.memoryPoolId)
    const preIsMove = (input.scope !== undefined && input.scope !== pre.scope) || preOwnerChanged
    // 与 add 相同：先锁目标 owner，串行化同一 owner 的并发改名/移入同名检查
    if (input.name !== undefined || preIsMove) {
      if (preTargetScope === 'agent') {
        const targetPool = preIsMove
          ? (input.memoryPoolId ?? agentTask?.memoryPoolId ?? null)
          : pre.memoryPoolId
        if (targetPool === null)
          throw new RpcError(
            'InvalidParams',
            '未绑定记忆池且未显式指定 memoryPoolId，不能移入 Agent Memory',
          )
        // 非移动：锁当前 owner 行以串行化同名检查，池软删也允许（owner 仍可改正文）
        await assertExists(tx, 'memoryPools', targetPool, true, !preIsMove)
      } else {
        const targetRepo = preIsMove ? (input.repoId ?? agentTask?.repoId ?? null) : pre.repoId
        if (targetRepo === null)
          throw new RpcError('InvalidParams', '移入 Repo Memory 需要提供 repoId')
        await assertExists(tx, 'repos', targetRepo, true, !preIsMove)
      }
    }
    // 锁行读取，保证 OCC：后到者在本事务内看到新 version 并报冲突
    const [row] = await loadByIds(tx, [input.id], { forUpdate: true })
    if (!row) throw new Error(`Memory ${input.id} 查询结果缺失`)
    if (row.deletedAt !== null) throw new RpcError('InvalidParams', '已忘记的 Memory 不能编辑')
    if (row.version !== input.ifVersion)
      throw new RpcError(
        'ObjectModified',
        `Memory 已被修改（当前 version=${row.version}），请重新运行 beecodeai memory list 取最新正文后重试`,
        { current: memoryItemData(row) },
      )
    await validateMemoryReferences(tx, [input.name, input.content])
    const targetScope = input.scope ?? (row.scope as MemoryScope)
    if (input.repoId !== undefined && targetScope !== 'repo')
      throw new RpcError('InvalidParams', '未选择 Repo scope 时不能传 repoId')
    if (input.memoryPoolId !== undefined && targetScope !== 'agent')
      throw new RpcError('InvalidParams', '选择 Repo scope 时不能传 memoryPoolId')
    const ownerChanged =
      (targetScope === 'repo' && input.repoId !== undefined && input.repoId !== row.repoId) ||
      (targetScope === 'agent' &&
        input.memoryPoolId !== undefined &&
        input.memoryPoolId !== row.memoryPoolId)
    const isMove = (input.scope !== undefined && input.scope !== row.scope) || ownerChanged
    const now = input.now ?? Date.now()
    let scope = row.scope as MemoryScope
    let memoryPoolId = row.memoryPoolId
    let repoId = row.repoId
    let createdAgentId = row.createdAgentId
    if (isMove) {
      scope = targetScope
      if (scope === 'agent') {
        // 显式 poolId 指定任意记忆池；未指定时用自己的绑定池
        const targetPool = input.memoryPoolId ?? agentTask?.memoryPoolId ?? null
        if (targetPool === null)
          throw new RpcError(
            'InvalidParams',
            '未绑定记忆池且未显式指定 memoryPoolId，不能移入 Agent Memory',
          )
        await assertExists(tx, 'memoryPools', targetPool)
        memoryPoolId = targetPool
        repoId = null
        createdAgentId = null
      } else {
        // 显式 repoId 指定任意仓库；未指定时 Agent 用当前任务仓库
        const targetRepo = input.repoId ?? agentTask?.repoId ?? null
        if (targetRepo === null)
          throw new RpcError('InvalidParams', '移入 Repo Memory 需要提供 repoId')
        await assertExists(tx, 'repos', targetRepo)
        repoId = targetRepo
        memoryPoolId = null
        if (agentTask) createdAgentId = agentTask.agentId
      }
    }
    // 源按当前 row 判定（不限池/库软删）；仅移动时目标必须是未删归属（任一越权即 403）
    await assertMemoryRowAccess(tx, input.access, row)
    if (isMove) {
      if (scope === 'agent') await assertMemoryPoolOwner(tx, input.access, memoryPoolId as number)
      else await assertRepoMemoryWrite(tx, input.access, repoId as number)
    }
    const nameChanged = input.name !== undefined && input.name !== row.name
    const contentChanged = input.content !== undefined && input.content !== row.content
    const targetName = input.name ?? row.name
    if ((input.name !== undefined || isMove) && targetName !== null && targetName.trim() !== '') {
      const conflicting = await findActiveMemoryByName(
        tx,
        { memoryPoolId, repoId },
        targetName,
        input.id,
      )
      if (conflicting)
        throw new RpcError(
          'ObjectAlreadyExists',
          `同名 Memory 已存在（id=${conflicting.id}），请改用 memory edit 合并到已有条目`,
          { existing: memoryItemData(conflicting) },
        )
    }
    await tx
      .update(memories)
      .set({
        scope,
        memoryPoolId,
        repoId,
        createdAgentId,
        ...(input.name === undefined && input.content === undefined
          ? {}
          : {
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.content === undefined ? {} : { content: input.content }),
              lastUsedTaskId: null,
              lastActivatedAt: now,
              updatedAt: now,
            }),
        ...(nameChanged || contentChanged || isMove
          ? { version: sql`${memories.version} + 1` }
          : {}),
      })
      .where(eq(memories.id, input.id))
    return { affected_memory_ids: [input.id] }
  })
}

export async function forgetAgentMemories(
  db: ServerOrm,
  input: MutationInput & { ids: number[] },
): Promise<AgentMemoryMutationResult> {
  return db.transaction(async (tx) => {
    const rows = await loadByIds(tx, input.ids)
    await authorizeAgentTask(tx, input.actor)
    await assertMemoriesAccess(tx, input.access, rows)
    if (rows.some((row) => row.deletedAt !== null))
      throw new RpcError('InvalidParams', '部分 Memory 已被忘记')
    const now = input.now ?? Date.now()
    await tx
      .update(memories)
      .set({ deletedAt: now, updatedAt: now, version: sql`${memories.version} + 1` })
      .where(inArray(memories.id, input.ids))
    return { affected_memory_ids: input.ids }
  })
}

function assertHuman(actor: AgentMemoryActor): void {
  if (actor.author_type !== 'human') throw new RpcError('InvalidParams', '此操作只能由 Human 执行')
}

export async function restoreAgentMemories(
  db: ServerOrm,
  input: MutationInput & { ids: number[] },
): Promise<AgentMemoryMutationResult> {
  return db.transaction(async (tx) => {
    assertHuman(input.actor)
    const rows = await loadByIds(tx, input.ids)
    await assertMemoriesAccess(tx, input.access, rows)
    if (rows.some((row) => row.deletedAt === null))
      throw new RpcError('InvalidParams', '部分 Memory 尚未被忘记')
    const now = input.now ?? Date.now()
    await tx
      .update(memories)
      .set({
        deletedAt: null,
        lastActivatedAt: now,
        updatedAt: now,
        version: sql`${memories.version} + 1`,
      })
      .where(inArray(memories.id, input.ids))
    return { affected_memory_ids: input.ids }
  })
}

export async function purgeAgentMemories(
  db: ServerOrm,
  input: MutationInput & { ids: number[] },
): Promise<AgentMemoryMutationResult> {
  return db.transaction(async (tx) => {
    assertHuman(input.actor)
    const rows = await loadByIds(tx, input.ids)
    await assertMemoriesAccess(tx, input.access, rows)
    if (rows.some((row) => row.deletedAt === null))
      throw new RpcError('InvalidParams', '只能永久删除已忘记的 Memory')
    await tx.delete(memoryReinforces).where(inArray(memoryReinforces.memoryId, input.ids))
    await tx.delete(memories).where(inArray(memories.id, input.ids))
    return { affected_memory_ids: input.ids }
  })
}

function escapeXml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
      })[character] as string,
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
      const content = memoryPayload(null, memory.content, memory.reinforce_notes)
        .split('\n')
        .map((line) => `    ${line}`)
        .join('\n')
      const name = memory.name === null ? '' : ` name="${escapeXml(memory.name)}"`
      return `  <memory id="${memory.id}"${name}>\n${content}\n  </memory>`
    })
    blocks.push(`<memory_scope scope="${scope}">\n${rendered.join('\n')}\n</memory_scope>`)
  }
  return blocks.join('\n')
}
