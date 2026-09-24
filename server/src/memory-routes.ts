import { eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, parse, type Register, sql } from './business-shared.js'
import { memoryPools, repos, tasks } from './db/schema.js'
import { RpcError } from './errors.js'
import { requireRepoReadActor, visibleRepoIds } from './repo-visibility.js'
import type { RpcHandler } from './rpc.js'
import {
  type AgentMemoryActor,
  type AgentMemoryMutationResult,
  type AgentMemoryReinforceRecord,
  type AgentMemoryState,
  type AgentMemoryView,
  addAgentMemories,
  editAgentMemory,
  forgetAgentMemories,
  listAgentMemoryState,
  type MemoryScope,
  purgeAgentMemories,
  reinforceAgentMemory,
  restoreAgentMemories,
} from './services/agent-memory.js'

const memoryId = z.number().int().positive()
const memoryContent = z
  .string()
  .refine((value) => value.trim().length > 0, { message: 'Memory 内容不能为空' })
const scopeSchema = z.enum(['agent', 'repo'])
const actorShape = {
  authorType: z.enum(['human', 'agent']),
  authorId: IdSchema.nullable().optional(),
  authorTaskId: IdSchema.nullable().optional(),
}
const ownerShape = { memoryPoolId: IdSchema.optional(), repoId: IdSchema.optional() }
function actor(value: {
  authorType: 'human' | 'agent'
  authorId?: number | null | undefined
  authorTaskId?: number | null | undefined
}): AgentMemoryActor {
  return {
    author_type: value.authorType,
    author_id: value.authorId ?? null,
    author_task_id: value.authorTaskId ?? null,
  }
}
function item(memory: AgentMemoryView, taskRepoNames: ReadonlyMap<number, string>) {
  return {
    id: memory.id,
    scope: memory.scope,
    memoryPoolId: memory.memory_pool_id,
    repoId: memory.repo_id,
    name: memory.name,
    content: memory.content,
    version: memory.version,
    createdTaskId: memory.created_task_id,
    createdTaskRepoName:
      memory.created_task_id === null ? null : (taskRepoNames.get(memory.created_task_id) ?? null),
    createdAgentId: memory.created_agent_id,
    lastUsedTaskId: memory.last_used_task_id,
    usedTaskCount: memory.used_task_count,
    lastActivatedAt: memory.last_activated_at,
    createdAt: memory.created_at,
    updatedAt: memory.updated_at,
    deletedAt: memory.deleted_at,
    status: memory.status,
    rank: memory.rank,
    contentTokens: memory.content_tokens,
    reinforceNotes: memory.reinforce_notes.map((note) => ({
      taskId: note.task_id,
      note: note.note,
      agentId: note.agent_id,
      createdAt: note.created_at,
    })),
  }
}
function state(value: AgentMemoryState, taskRepoNames: ReadonlyMap<number, string>) {
  return {
    effectiveContexts: Object.fromEntries(
      Object.entries(value.effective_contexts).map(([scope, context]) => [
        scope,
        {
          capacityTokens: context?.capacity_tokens,
          usedTokens: context?.used_tokens,
          totalTokens: context?.total_tokens,
        },
      ]),
    ),
    items: value.memories.map((memory) => item(memory, taskRepoNames)),
  }
}
function receipt(value: AgentMemoryMutationResult) {
  return { affectedMemoryIds: value.affected_memory_ids }
}
function reinforce(value: AgentMemoryReinforceRecord) {
  return {
    memoryId: value.memory_id,
    taskId: value.task_id,
    agentId: value.agent_id,
    note: value.note,
    createdAt: value.created_at,
  }
}
async function assertPublicMemoryPoolOwner(
  ctx: Parameters<RpcHandler>[0],
  input: {
    authorType: 'human' | 'agent'
    memoryPoolId?: number | undefined
  },
) {
  if (input.authorType !== 'human' || input.memoryPoolId === undefined) return
  const [pool] = await sql(ctx)
    .select({ id: memoryPools.id, deletedAt: memoryPools.deletedAt })
    .from(memoryPools)
    .where(eq(memoryPools.id, input.memoryPoolId))
    .limit(1)
  if (!pool || pool.deletedAt !== null)
    throw new RpcError('ObjectNotFound', 'Memory Pool not found', {
      objectType: 'memoryPool',
      objectId: input.memoryPoolId,
    })
}
const memoryList: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({
        ...actorShape,
        ...ownerShape,
        scopes: z.array(scopeSchema).min(1).optional(),
        includeForgotten: z.boolean().optional(),
      })
      .strict(),
    raw,
  )
  await assertPublicMemoryPoolOwner(ctx, p)
  const db = sql(ctx)
  const projected = await listAgentMemoryState(db, {
    actor: actor(p),
    ...(p.scopes === undefined ? {} : { scopes: p.scopes as MemoryScope[] }),
    ...(p.memoryPoolId === undefined ? {} : { memoryPoolId: p.memoryPoolId }),
    ...(p.repoId === undefined ? {} : { repoId: p.repoId }),
    ...(p.includeForgotten === undefined ? {} : { includeForgotten: p.includeForgotten }),
  })
  // repo scope 的 Memory 正文只保留可见库；被隐藏时该 scope 上下文清零（不泄露正文/计数）。
  const actorUser = await requireRepoReadActor(ctx)
  const visible = await visibleRepoIds(db, actorUser)
  const visibleMemories = projected.memories.filter(
    (memory) => memory.repo_id === null || visible.has(memory.repo_id),
  )
  const value =
    visibleMemories.length === projected.memories.length
      ? projected
      : {
          ...projected,
          memories: visibleMemories,
          effective_contexts: projected.effective_contexts.repo
            ? {
                ...projected.effective_contexts,
                repo: {
                  ...projected.effective_contexts.repo,
                  used_tokens: 0,
                  total_tokens: 0,
                },
              }
            : projected.effective_contexts,
        }
  const taskIds = [
    ...new Set(
      value.memories.flatMap((memory) =>
        memory.created_task_id === null ? [] : [memory.created_task_id],
      ),
    ),
  ]
  const taskRows =
    taskIds.length === 0
      ? []
      : await db
          .select({ taskId: tasks.id, repoName: repos.name })
          .from(tasks)
          .innerJoin(repos, eq(repos.id, tasks.repoId))
          .where(inArray(tasks.id, taskIds))
  return state(value, new Map(taskRows.map((row) => [row.taskId, row.repoName])))
}
const memoryAdd: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({
        ...actorShape,
        ...ownerShape,
        scope: scopeSchema,
        name: z.string(),
        contents: z.array(memoryContent).min(1),
      })
      .strict(),
    raw,
  )
  await assertPublicMemoryPoolOwner(ctx, p)
  return receipt(
    await addAgentMemories(sql(ctx), {
      actor: actor(p),
      ...(p.memoryPoolId === undefined ? {} : { memoryPoolId: p.memoryPoolId }),
      ...(p.repoId === undefined ? {} : { repoId: p.repoId }),
      scope: p.scope as MemoryScope,
      name: p.name,
      contents: p.contents,
    }),
  )
}
const memoryReinforce: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ ...actorShape, id: memoryId, note: z.string() }).strict(), raw)
  return reinforce(
    await reinforceAgentMemory(sql(ctx), { actor: actor(p), id: p.id, note: p.note }),
  )
}
const memoryEdit: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({
        ...actorShape,
        id: memoryId,
        ifVersion: z.number().int().positive().optional(),
        name: z.string().optional(),
        content: memoryContent.optional(),
        scope: scopeSchema.optional(),
        repoId: IdSchema.optional(),
        memoryPoolId: IdSchema.optional(),
      })
      .strict()
      .refine(
        (value) =>
          value.name !== undefined ||
          value.content !== undefined ||
          value.scope !== undefined ||
          value.repoId !== undefined ||
          value.memoryPoolId !== undefined,
        {
          message: 'name、content、scope 与 owner 至少提供一个',
        },
      ),
    raw,
  )
  if (p.ifVersion === undefined)
    throw new RpcError(
      'InvalidParams',
      'memory edit 需要 ifVersion：先运行 beecodeai memory list 取 version',
    )
  return receipt(
    await editAgentMemory(sql(ctx), {
      actor: actor(p),
      id: p.id,
      ifVersion: p.ifVersion,
      ...(p.name === undefined ? {} : { name: p.name }),
      ...(p.content === undefined ? {} : { content: p.content }),
      ...(p.scope === undefined ? {} : { scope: p.scope as MemoryScope }),
      ...(p.repoId === undefined ? {} : { repoId: p.repoId }),
      ...(p.memoryPoolId === undefined ? {} : { memoryPoolId: p.memoryPoolId }),
    }),
  )
}
function batchHandler(
  operation: (
    db: ReturnType<typeof sql>,
    input: { actor: AgentMemoryActor; ids: number[] },
  ) => Promise<AgentMemoryMutationResult>,
): RpcHandler {
  return async (ctx, raw) => {
    const p = parse(z.object({ ...actorShape, ids: z.array(memoryId).min(1) }).strict(), raw)
    return receipt(await operation(sql(ctx), { actor: actor(p), ids: p.ids }))
  }
}
export function registerMemoryRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'memory/list': memoryList,
    'memory/add': memoryAdd,
    'memory/edit': memoryEdit,
    'memory/reinforce': memoryReinforce,
    'memory/forget': batchHandler(forgetAgentMemories),
    'memory/restore': batchHandler(restoreAgentMemories),
    'memory/purge': batchHandler(purgeAgentMemories),
  }))
    register(method, handler)
}
