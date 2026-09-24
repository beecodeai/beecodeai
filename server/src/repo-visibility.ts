import { and, eq, exists, inArray, or } from 'drizzle-orm'
import { parseAttachmentRef } from './attachment-ref.js'
import type { ServerOrm } from './db/database.js'
import {
  attachments,
  computers,
  credentials,
  repoMembers,
  repos,
  sessions,
  tasks,
  users,
  workfiles,
} from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import { type HandlerCtx, RpcError } from './rpc.js'
import { parseWorkfileRef } from './workfile-ref.js'

/**
 * 代码库读权限的唯一判定定义（S2a 读权限底座）。
 * actor 统一为 { userId, isSuperAdmin }：Human 取 principal；Agent 取其 Computer 的 owner（含超管）。
 * visible = internal ∪ (private ∩ (owner ∪ member))；超管 = 全部（systemTest 由各入口自身过滤处理）。
 */
export type RepoReadActor = { userId: number; isSuperAdmin: boolean }

/** 可见集缓存 TTL（毫秒）：撤权/加权限/新建库最多 1s 生效。 */
export const REPO_VISIBILITY_TTL_MS = 1000
/** 可见集缓存 LRU 上限（条）；正确性不依赖上限，只是内存硬边界。 */
export const REPO_VISIBILITY_CACHE_MAX_ENTRIES = 1024

type VisibilityCacheEntry = { ids: Set<number>; fetchedAt: number }
const visibilityCache = new Map<number, VisibilityCacheEntry>()

/** 仅测试用：清空可见集缓存，避免同进程内 TTL 窗口造成串扰。 */
export function clearRepoVisibilityCache(userId?: number): void {
  if (userId === undefined) visibilityCache.clear()
  else visibilityCache.delete(userId)
}

function cacheRead(userId: number): Set<number> | undefined {
  const entry = visibilityCache.get(userId)
  if (!entry) return undefined
  if (Date.now() - entry.fetchedAt > REPO_VISIBILITY_TTL_MS) {
    visibilityCache.delete(userId)
    return undefined
  }
  // LRU：命中即移到队尾（Map 保持插入顺序）。
  visibilityCache.delete(userId)
  visibilityCache.set(userId, entry)
  return entry.ids
}

function cacheWrite(userId: number, ids: Set<number>): void {
  visibilityCache.delete(userId)
  visibilityCache.set(userId, { ids, fetchedAt: Date.now() })
  while (visibilityCache.size > REPO_VISIBILITY_CACHE_MAX_ENTRIES) {
    const oldest = visibilityCache.keys().next().value
    if (oldest === undefined) break
    visibilityCache.delete(oldest)
  }
}

export function repoReadActorForHuman(userId: number, isSuperAdmin: boolean): RepoReadActor {
  return { userId, isSuperAdmin }
}

/** 认证 principal 的 effective userId：Human 本人；Agent 其 Computer owner；无主体 null。 */
export async function principalUserId(
  deps: ServerDependencies,
  auth: {
    humanPrincipal?: { userId: number } | undefined
    agentPrincipal?: { computerId: number } | undefined
    computerPrincipal?: { computerId: number } | undefined
  },
): Promise<number | null> {
  if (auth.humanPrincipal) return auth.humanPrincipal.userId
  const computerId = auth.agentPrincipal?.computerId ?? auth.computerPrincipal?.computerId
  if (computerId !== undefined) {
    const [row] = await deps.db.orm
      .select({ ownerUserId: computers.ownerUserId })
      .from(computers)
      .where(eq(computers.id, computerId))
      .limit(1)
    return row ? Number(row.ownerUserId) : null
  }
  return null
}

export async function resolveRepoReadActor(ctx: HandlerCtx): Promise<RepoReadActor | null> {
  if (ctx.humanPrincipal)
    return repoReadActorForHuman(ctx.humanPrincipal.userId, ctx.humanPrincipal.isSuperAdmin)
  if (ctx.agentPrincipal) {
    const [row] = await ctx.deps.db.orm
      .select({ ownerUserId: computers.ownerUserId, isSuperAdmin: users.isSuperAdmin })
      .from(computers)
      .leftJoin(users, eq(users.id, computers.ownerUserId))
      .where(eq(computers.id, ctx.agentPrincipal.computerId))
      .limit(1)
    if (!row) return null
    return { userId: Number(row.ownerUserId), isSuperAdmin: row.isSuperAdmin === true }
  }
  return null
}

export async function requireRepoReadActor(ctx: HandlerCtx): Promise<RepoReadActor> {
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', 'Authentication is required')
  return actor
}

/**
 * 全量可见集白名单（fail-closed）：查询失败向上抛（不静默当空集）。
 * 不按 deletedAt 过滤——软删 internal 仍全员可见、软删 private 仅 owner/成员可见，与 task/get、task/list 现状一致。
 */
export async function visibleRepoIds(db: ServerOrm, actor: RepoReadActor): Promise<Set<number>> {
  if (actor.isSuperAdmin) {
    const rows = await db.select({ id: repos.id }).from(repos)
    return new Set(rows.map((row) => Number(row.id)))
  }
  const cached = cacheRead(actor.userId)
  if (cached) return cached
  const rows = await db
    .select({ id: repos.id })
    .from(repos)
    .where(
      or(
        eq(repos.visibility, 'internal'),
        eq(repos.ownerUserId, actor.userId),
        exists(
          db
            .select({ id: repoMembers.id })
            .from(repoMembers)
            .where(and(eq(repoMembers.repoId, repos.id), eq(repoMembers.userId, actor.userId))),
        ),
      ),
    )
  const ids = new Set(rows.map((row) => Number(row.id)))
  cacheWrite(actor.userId, ids)
  return ids
}

export async function canReadRepo(
  db: ServerOrm,
  actor: RepoReadActor | null,
  repoId: number,
): Promise<boolean> {
  if (!actor) return false
  const visible = await visibleRepoIds(db, actor)
  return visible.has(repoId)
}

export function repoPermissionDenied(): never {
  throw new RpcError('PermissionDenied', '你没有访问该代码库的权限，请联系负责人')
}

export interface TaskReadTarget {
  id: number
  repoId: number
  parentTaskId: number | null
}

export async function taskReadTarget(
  db: ServerOrm,
  taskId: number,
): Promise<TaskReadTarget | undefined> {
  const [row] = await db
    .select({ id: tasks.id, repoId: tasks.repoId, parentTaskId: tasks.parentTaskId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1)
  if (!row) return undefined
  return {
    id: Number(row.id),
    repoId: Number(row.repoId),
    parentTaskId: row.parentTaskId === null ? null : Number(row.parentTaskId),
  }
}

export async function repoIdForTask(db: ServerOrm, taskId: number): Promise<number | undefined> {
  const target = await taskReadTarget(db, taskId)
  return target?.repoId
}

export async function repoIdForSession(
  db: ServerOrm,
  sessionId: number,
): Promise<number | undefined> {
  const [row] = await db
    .select({ repoId: tasks.repoId })
    .from(sessions)
    .innerJoin(tasks, eq(tasks.id, sessions.taskId))
    .where(eq(sessions.id, sessionId))
    .limit(1)
  return row ? Number(row.repoId) : undefined
}

export async function sessionTaskTarget(
  db: ServerOrm,
  sessionId: number,
): Promise<TaskReadTarget | undefined> {
  const [row] = await db
    .select({ taskId: sessions.taskId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1)
  if (!row) return undefined
  return taskReadTarget(db, Number(row.taskId))
}

export async function repoIdForCredential(
  db: ServerOrm,
  credentialId: number,
): Promise<number | undefined> {
  const [row] = await db
    .select({ repoId: credentials.repoId })
    .from(credentials)
    .where(eq(credentials.id, credentialId))
    .limit(1)
  return row && row.repoId !== null ? Number(row.repoId) : undefined
}

export type ResourceAccess = 'missing' | 'allowed' | 'denied'

/** 库级判定：附件/Workfile/会话等库资源只按库可见性（不使用任何任务级例外）。 */
async function taskRepoAccess(
  db: ServerOrm,
  actor: RepoReadActor,
  taskId: number,
): Promise<ResourceAccess> {
  if (actor.isSuperAdmin) return 'allowed'
  const target = await taskReadTarget(db, taskId)
  // 归属 Task 缺失属数据不一致：无私有库可泄露，保持原行为（放行）。
  if (!target) return 'allowed'
  return (await canReadRepo(db, actor, target.repoId)) ? 'allowed' : 'denied'
}

/** 附件读判定：taskId 非空按 task->repo；taskId 为空按上传者（历史 NULL 仅超管）。 */
export async function attachmentReadAccess(
  db: ServerOrm,
  actor: RepoReadActor,
  attachmentId: string,
): Promise<ResourceAccess> {
  const [row] = await db
    .select({ taskId: attachments.taskId, createdByUserId: attachments.createdByUserId })
    .from(attachments)
    .where(eq(attachments.id, attachmentId))
    .limit(1)
  if (!row) return 'missing'
  if (row.taskId !== null) return taskRepoAccess(db, actor, Number(row.taskId))
  if (actor.isSuperAdmin) return 'allowed'
  return row.createdByUserId !== null && Number(row.createdByUserId) === actor.userId
    ? 'allowed'
    : 'denied'
}

/** Workfile 读判定：按 sourceTaskId -> repo。 */
export async function workfileReadAccess(
  db: ServerOrm,
  actor: RepoReadActor,
  workfileId: number,
): Promise<ResourceAccess> {
  const [row] = await db
    .select({ sourceTaskId: workfiles.sourceTaskId })
    .from(workfiles)
    .where(eq(workfiles.id, workfileId))
    .limit(1)
  if (!row) return 'missing'
  return taskRepoAccess(db, actor, Number(row.sourceTaskId))
}

export type FileRefAccess = 'invalid' | ResourceAccess

/** 文件 ref（附件/Workfile）读判定；非法/不支持的 ref 返回 invalid（由调用方维持 InvalidParams）。 */
export async function fileRefReadAccess(
  db: ServerOrm,
  actor: RepoReadActor,
  ref: string,
): Promise<FileRefAccess> {
  if (ref.startsWith('mention://attachment/')) {
    let location: ReturnType<typeof parseAttachmentRef>
    try {
      location = parseAttachmentRef(ref)
    } catch {
      return 'invalid'
    }
    return attachmentReadAccess(db, actor, location.id)
  }
  if (ref.startsWith('mention://workfile/')) {
    let location: ReturnType<typeof parseWorkfileRef>
    try {
      location = parseWorkfileRef(ref)
    } catch {
      return 'invalid'
    }
    return workfileReadAccess(db, actor, location.id)
  }
  return 'invalid'
}

/**
 * child_event 读侧脱敏（getEvents 与 WS 投影共用）：事件内嵌被引用子任务的标题/阶段，
 * 调用方不可读该子任务时置占位并去掉 title/stage 字段，不整条丢弃。
 */
export async function redactInvisibleChildEvents(
  db: ServerOrm,
  actor: RepoReadActor | null,
  rows: Record<string, unknown>[],
): Promise<void> {
  if (!actor) return
  const childTaskIds = [
    ...new Set(
      rows
        .filter((row) => row.type === 'child_event' && Number.isInteger(row.relatedTaskId))
        .map((row) => Number(row.relatedTaskId)),
    ),
  ]
  if (childTaskIds.length === 0) return
  const visible = await visibleRepoIds(db, actor)
  const readable = new Map<number, boolean>()
  for (const childTaskId of childTaskIds) {
    const target = await taskReadTarget(db, childTaskId)
    readable.set(childTaskId, !target || visible.has(target.repoId))
  }
  for (const row of rows) {
    if (row.type !== 'child_event') continue
    if (readable.get(Number(row.relatedTaskId)) !== false) continue
    row.content = '[子任务] 工作流状态变更（无权限查看）'
    delete row.workflowAction
    delete row.oldStage
    delete row.newStage
  }
}

/** D8 引用剔除：只剔除「存在但 actor 不可读」的 ref；不存在/格式非法维持现状。 */
export interface MentionFilter {
  hiddenRepoIds: ReadonlySet<number>
  hiddenCredentialIds: ReadonlySet<number>
}

export async function computeMentionFilter(
  db: ServerOrm,
  actor: RepoReadActor,
  mentions: { repoIds: readonly number[]; credentialIds: readonly number[] },
): Promise<MentionFilter> {
  const visible = await visibleRepoIds(db, actor)
  const hiddenRepoIds = new Set<number>()
  if (mentions.repoIds.length > 0) {
    const rows = await db
      .select({ id: repos.id })
      .from(repos)
      .where(inArray(repos.id, [...mentions.repoIds]))
    for (const row of rows) {
      const id = Number(row.id)
      if (!visible.has(id)) hiddenRepoIds.add(id)
    }
  }
  const hiddenCredentialIds = new Set<number>()
  if (mentions.credentialIds.length > 0) {
    const rows = await db
      .select({ id: credentials.id, repoId: credentials.repoId })
      .from(credentials)
      .where(inArray(credentials.id, [...mentions.credentialIds]))
    for (const row of rows) {
      if (row.repoId !== null && !visible.has(Number(row.repoId)))
        hiddenCredentialIds.add(Number(row.id))
    }
  }
  return { hiddenRepoIds, hiddenCredentialIds }
}

export function filterMentions(
  mentions: { repoIds: readonly number[]; credentialIds: readonly number[] },
  filter: MentionFilter | undefined,
): { repoIds: number[]; credentialIds: number[] } {
  if (!filter) return { repoIds: [...mentions.repoIds], credentialIds: [...mentions.credentialIds] }
  return {
    repoIds: mentions.repoIds.filter((id) => !filter.hiddenRepoIds.has(id)),
    credentialIds: mentions.credentialIds.filter((id) => !filter.hiddenCredentialIds.has(id)),
  }
}
