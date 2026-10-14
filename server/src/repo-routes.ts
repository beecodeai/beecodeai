import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { assertUsableRepoAgent } from './active-agents.js'
import { type AuditFields, type AuditScalar, recordAudit, requireAuditActor } from './audit.js'
import {
  activeAgentIdSet,
  assertComputer,
  assertRepo,
  sql as db,
  getRow,
  IdSchema,
  NameSchema,
  stamp as now,
  numberArray,
  objectNotFound,
  parse,
  type Register,
  repoAgentsByIds,
  repoCredentialIdsMap,
  repoMembersByRepo,
  repoPinnedAtMap,
  repoRow,
  resolveRepoOwner,
} from './business-shared.js'
import {
  agents,
  computers,
  credentialRepos,
  credentials,
  repoMembers,
  repos,
  repoUserPrefs,
  tasks,
  users,
} from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { closeTaskAndChainRecurring } from './recurring-task.js'
import {
  canGovernRepo,
  canUseRepo,
  clearRepoVisibilityCache,
  isRepoGovernor,
  manageableRepoIds,
  repoMemberUserIds,
  requireRepoReadActor,
  resolveRepoReadActor,
  visibleRepoIds,
} from './repo-visibility.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { assertHumanOrPrivileged, requireResourceActor } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { deleteTaskCredentials } from './task-credentials.js'
import { lockTaskRows } from './task-events.js'
import { revokeUserFromOpenTasks } from './user-revocation.js'

function validateGitUrl(url: string): string | null {
  if (url.startsWith('-')) return `gitUrl 不能以 "-" 开头：${url}`
  if (url.startsWith('/')) return null
  const allowedSchemes = ['https://', 'http://', 'git@', 'ssh://', 'git://', 'file://']
  if (!allowedSchemes.some((scheme) => url.startsWith(scheme)))
    return `不支持的 gitUrl 格式，允许：${allowedSchemes.join(', ')}，或绝对路径`
  // git url 明文入库（SEC-01 决策：gitUrl/initSh 不加密），因此入口必须拒绝内嵌凭据，
  // 否则 DB/备份泄露会直接暴露 PAT。标准 SSH 用户名（ssh://git@host、git@host:path）放行。
  if (url.startsWith('git@')) {
    if (url.slice(0, url.indexOf('@')).includes(':')) return `gitUrl 不能内嵌凭据：${url}`
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return `gitUrl 无效：${url}`
  }
  if (parsed.password !== '') return `gitUrl 不能内嵌凭据：${url}`
  if (parsed.protocol !== 'ssh:' && parsed.username !== '') return `gitUrl 不能内嵌凭据：${url}`
  return null
}

/**
 * repo create/update 的文本入参归一：去掉首尾空白；空串归 null；
 * undefined（未提供）保持 undefined——update 用它区分“保持原值”。
 */
function normalizeRepoText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

const INVALID_BRANCH_CHARS = '~^:?*[\\'

/**
 * 分支名按 `git check-ref-format --branch` 规则校验（man git-check-ref-format）。
 * undefined 保持 undefined；null / 空 / 纯空白回落 'main'；非法抛 InvalidParams。
 */
function normalizeBranch(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined
  const branch = (value ?? '').trim()
  if (branch === '') return 'main'
  const error = validateBranchName(branch)
  if (error) throw new RpcError('InvalidParams', error)
  return branch
}

/** 合法返回 null，非法返回可展示文案；规则逐例对齐 git check-ref-format --branch。 */
function validateBranchName(branch: string): string | null {
  if (branch.startsWith('-')) return `分支名不能以 "-" 开头：${branch}`
  if (branch === 'HEAD') return `分支名不能是 HEAD：${branch}`
  for (const char of branch) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x20 || code === 0x7f || INVALID_BRANCH_CHARS.includes(char))
      return `分支名不能包含空格、控制字符或 ~ ^ : ? * [ \\ 之一：${branch}`
  }
  if (branch.includes('..')) return `分支名不能包含 ".."：${branch}`
  if (branch.includes('@{')) return `分支名不能包含 "@{"：${branch}`
  if (branch.startsWith('/') || branch.endsWith('/') || branch.includes('//'))
    return `分支名不能以 "/" 开头或结尾，也不能包含 "//"：${branch}`
  if (branch.endsWith('.')) return `分支名不能以 "." 结尾：${branch}`
  for (const part of branch.split('/')) {
    if (part.startsWith('.')) return `分支名的每一段不能以 "." 开头：${branch}`
    if (part.endsWith('.lock')) return `分支名的每一段不能以 ".lock" 结尾：${branch}`
  }
  return null
}

/** create/update 共用：一次归一 gitUrl / localPath / branch。 */
function normalizeRepoInput(p: {
  gitUrl?: string | null | undefined
  localPath?: string | null | undefined
  branch?: string | null | undefined
}) {
  return {
    gitUrl: normalizeRepoText(p.gitUrl),
    localPath: normalizeRepoText(p.localPath),
    branch: normalizeBranch(p.branch),
  }
}

const REPO_UPDATE_VALUE_FIELDS = [
  'name',
  'computerId',
  'localPath',
  'branch',
  'description',
  'ownerUserId',
  'subdirectory',
  'allowInitScript',
  'gitUrl',
] as const

function auditScalar(value: unknown): AuditScalar {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return value
  return String(value)
}

/**
 * repo/update 的变更字段：只收集白名单内真正变化的字段；initSh / workdirCacheJson
 * 只记 changed 布尔、值不落审计。无任何变更时返回 null（不写成功行）。
 */
function repoUpdateChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): { before: AuditFields; after: AuditFields } | null {
  const beforeFields: AuditFields = {}
  const afterFields: AuditFields = {}
  for (const field of REPO_UPDATE_VALUE_FIELDS) {
    const prev = auditScalar(before[field])
    const next = auditScalar(after[field])
    if (prev !== next) {
      beforeFields[field] = prev
      afterFields[field] = next
    }
  }
  if (auditScalar(before.initSh) !== auditScalar(after.initSh)) afterFields.initShChanged = true
  if (auditScalar(before.workdirCacheJson) !== auditScalar(after.workdirCacheJson))
    afterFields.workdirCacheChanged = true
  if (Object.keys(beforeFields).length === 0 && Object.keys(afterFields).length === 0) return null
  return { before: beforeFields, after: afterFields }
}

async function requireUseRepo(ctx: Parameters<RpcHandler>[0], repoId: number) {
  const orm = db(ctx)
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (!(await canUseRepo(orm, actor, repoId)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  return actor
}

async function requireGovernRepo(ctx: Parameters<RpcHandler>[0], repoId: number) {
  const orm = db(ctx)
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (!(await canGovernRepo(orm, actor, repoId)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  return actor
}

const repoCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      name: NameSchema,
      repoType: z.enum(['git', 'local_path', 'empty']).optional().default('git'),
      computerId: IdSchema.nullable().optional(),
      gitUrl: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      localPath: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allowInitScript: z.boolean().optional(),
      initSh: z.string().nullable().optional(),
      workdirCacheJson: z.string().nullable().optional(),
    }),
    raw,
  )
  const orm = db(ctx)
  const actor = await resolveRepoReadActor(ctx)
  const input = normalizeRepoInput(p)
  if (p.repoType === 'git') {
    if (!input.gitUrl || input.localPath)
      throw new RpcError('InvalidParams', 'Git 代码库需要填写 gitUrl，且不能填写 localPath')
    const urlError = validateGitUrl(input.gitUrl)
    if (urlError) throw new RpcError('InvalidParams', urlError)
  } else if (p.repoType === 'local_path') {
    if (
      !p.computerId ||
      !input.localPath ||
      input.gitUrl ||
      p.subdirectory ||
      p.allowInitScript ||
      p.initSh ||
      p.workdirCacheJson
    )
      throw new RpcError(
        'InvalidParams',
        'localPath 代码库需要 computerId 和 localPath，且不能配置 Git 和初始化脚本',
      )
    await assertComputer(orm, p.computerId)
  } else {
    if (
      input.gitUrl ||
      input.localPath ||
      p.subdirectory ||
      p.allowInitScript ||
      p.initSh ||
      p.workdirCacheJson
    )
      throw new RpcError('InvalidParams', '空代码库不能配置 Git、localPath、子目录和初始化脚本')
    if (p.computerId !== undefined && p.computerId !== null) await assertComputer(orm, p.computerId)
  }
  // owner 只从 principal 派生，不接受请求体自带：Human=自己；Agent=其所属 Computer 的 owner。
  const ownerUserId = ctx.agentPrincipal
    ? Number((await assertComputer(orm, ctx.agentPrincipal.computerId)).ownerUserId)
    : (ctx.humanPrincipal?.userId ?? null)
  const auditActor = await requireAuditActor(ctx)
  const time = now()
  try {
    const created = await orm.transaction(async (tx) => {
      const [row] = await tx
        .insert(repos)
        .values({
          ownerUserId,
          name: p.name,
          repoType: p.repoType,
          computerId: p.repoType === 'git' ? null : (p.computerId ?? null),
          gitUrl: input.gitUrl ?? null,
          branch: input.branch ?? 'main',
          localPath: input.localPath ?? null,
          description: p.description ?? null,
          subdirectory: p.subdirectory ?? null,
          allowInitScript: p.allowInitScript ?? false,
          initSh: p.initSh ?? null,
          workdirCacheJson: p.workdirCacheJson ?? null,
          createdAt: time,
          updatedAt: time,
        })
        .returning()
      if (!row) throw new Error('Repo insert returned no row')
      await recordAudit(tx, {
        action: 'repo/create',
        targetType: 'repo',
        targetId: row.id,
        targetName: row.name,
        actor: auditActor,
        after: { name: row.name, repoType: row.repoType, ownerUserId: row.ownerUserId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return row
    })
    const owner = await resolveRepoOwner(orm, created.ownerUserId)
    // 写后立即失效可见集缓存：新建库/改 owner/成员变化无需等 TTL，保持既有「立即可见」。
    clearRepoVisibilityCache()
    return {
      ...repoRow(created, []),
      canGovern: isRepoGovernor(actor, created.ownerUserId),
      owner,
      members: [],
      agents: [],
    }
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const repoList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  const visible = [...(await visibleRepoIds(orm, actor))]
  const rows = await orm
    .select()
    .from(repos)
    .where(
      and(
        ne(repos.repoType, 'systemTest'),
        isNull(repos.deletedAt),
        visible.length === 0 ? sql`false` : inArray(repos.id, visible),
      ),
    )
    .orderBy(asc(sql`lower(${repos.name})`), asc(repos.id))
  const repoIds = rows.map((row) => Number(row.id))
  const credentialIdsByRepo = await repoCredentialIdsMap(orm, repoIds)
  const userMemberCounts = new Map<number, number>()
  if (repoIds.length > 0) {
    const memberRows = await orm
      .select({ repoId: repoMembers.repoId, count: sql<number>`count(*)::int` })
      .from(repoMembers)
      .where(inArray(repoMembers.repoId, repoIds))
      .groupBy(repoMembers.repoId)
    for (const row of memberRows) userMemberCounts.set(Number(row.repoId), Number(row.count))
  }
  const activeAgents = await activeAgentIdSet(orm)
  const managing = actor.isSuperAdmin ? null : await manageableRepoIds(orm, actor)
  // pinnedAt 是 Human 个人偏好；Agent 调用（daemon CLI）无 humanPrincipal → null。
  const pinnedByRepo = await repoPinnedAtMap(orm, ctx.humanPrincipal?.userId, repoIds)
  return {
    items: rows.map((row) => ({
      ...repoRow(row, credentialIdsByRepo.get(Number(row.id)) ?? []),
      canManage: actor.isSuperAdmin || (managing?.has(Number(row.id)) ?? false),
      canGovern: isRepoGovernor(actor, row.ownerUserId),
      userMemberCount: userMemberCounts.get(Number(row.id)) ?? 0,
      agentCount: numberArray(row.agentIds).filter((id) => activeAgents.has(id)).length,
      pinnedAt: pinnedByRepo.get(Number(row.id)) ?? null,
      initSource: row.initSh === null ? 'repo_file' : 'database',
      workdirCacheSource: row.workdirCacheJson === null ? 'repo_file' : 'database',
    })),
  }
}

const repoGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  const row = await getRow(orm, 'repos', p.id)
  if (!row || row.repoType === 'systemTest' || row.deletedAt !== null) objectNotFound('repo', p.id)
  const [credentialIdsByRepo, memberMap, owner] = await Promise.all([
    repoCredentialIdsMap(orm, [p.id]),
    repoMembersByRepo(orm, [p.id]),
    resolveRepoOwner(orm, row.ownerUserId),
  ])
  const agents = await repoAgentsByIds(orm, p.id, numberArray(row.agentIds))
  const pinnedByRepo = await repoPinnedAtMap(orm, ctx.humanPrincipal?.userId, [p.id])
  return {
    ...repoRow(row, credentialIdsByRepo.get(p.id) ?? []),
    canManage: actor.isSuperAdmin || (await manageableRepoIds(orm, actor)).has(p.id),
    canGovern: isRepoGovernor(actor, row.ownerUserId),
    pinnedAt: pinnedByRepo.get(p.id) ?? null,
    owner,
    members: memberMap.get(p.id) ?? [],
    agents,
  }
}

const repoSetPinned: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, pinned: z.boolean() }), raw)
  const userId = ctx.humanPrincipal?.userId
  if (!userId) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  const orm = db(ctx)
  await assertRepo(orm, p.id)
  const at = now()
  await orm.transaction(async (tx) => {
    const [existing] = await tx
      .select({ pinnedAt: repoUserPrefs.pinnedAt })
      .from(repoUserPrefs)
      .where(and(eq(repoUserPrefs.userId, userId), eq(repoUserPrefs.repoId, p.id)))
      .limit(1)
    const alreadyPinned = existing?.pinnedAt != null
    // 与 task/setPinned 对齐：仅布尔状态变化时写入，同值重复置顶不刷新时间。
    if (p.pinned === alreadyPinned) return
    await tx
      .insert(repoUserPrefs)
      .values({ userId, repoId: p.id, pinnedAt: p.pinned ? at : null, updatedAt: at })
      .onConflictDoUpdate({
        target: [repoUserPrefs.userId, repoUserPrefs.repoId],
        set: { pinnedAt: p.pinned ? at : null, updatedAt: at },
      })
  })
  const [state] = await orm
    .select({ pinnedAt: repoUserPrefs.pinnedAt })
    .from(repoUserPrefs)
    .where(and(eq(repoUserPrefs.userId, userId), eq(repoUserPrefs.repoId, p.id)))
    .limit(1)
  return { id: p.id, pinnedAt: state?.pinnedAt == null ? null : Number(state.pinnedAt) }
}

const repoUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      name: NameSchema.optional(),
      repoType: z.enum(['git', 'local_path', 'empty']).optional(),
      computerId: IdSchema.nullable().optional(),
      localPath: z.string().nullable().optional(),
      gitUrl: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      ownerUserId: IdSchema.nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allowInitScript: z.boolean().optional(),
      initSh: z.string().nullable().optional(),
      workdirCacheJson: z.string().nullable().optional(),
    }),
    raw,
  )
  const orm = db(ctx)
  const current = await getRow(orm, 'repos', p.id)
  if (!current || current.deletedAt !== null) objectNotFound('repo', p.id)
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  const currentOwner = current.ownerUserId === null ? null : Number(current.ownerUserId)
  const changesOwner = p.ownerUserId !== undefined && p.ownerUserId !== currentOwner
  if (changesOwner) {
    if (!(await canGovernRepo(orm, actor, p.id)))
      throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
    await assertHumanOrPrivileged(ctx)
  } else if (!(await canUseRepo(orm, actor, p.id))) {
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  }
  if (p.ownerUserId !== undefined && p.ownerUserId !== null) {
    const [ownerUser] = await orm
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, p.ownerUserId))
      .limit(1)
    if (!ownerUser) objectNotFound('user', p.ownerUserId)
  }
  if (p.repoType !== undefined && p.repoType !== current.repoType)
    throw new RpcError('ImmutableField', '代码库类型不能修改')
  const targetType = String(current.repoType)
  const input = normalizeRepoInput(p)
  const targetLocalPath =
    input.localPath === undefined ? (current.localPath as string | null) : input.localPath
  const targetGitUrl = input.gitUrl === undefined ? (current.gitUrl as string | null) : input.gitUrl
  const targetComputerId =
    targetType === 'git'
      ? null
      : p.computerId === undefined
        ? (current.computerId as number | null)
        : p.computerId
  const targetSubdirectory =
    p.subdirectory === undefined ? (current.subdirectory as string | null) : p.subdirectory
  const targetAllowInitScript =
    p.allowInitScript === undefined ? current.allowInitScript === true : p.allowInitScript
  const targetInitSh = p.initSh === undefined ? (current.initSh as string | null) : p.initSh
  const targetWorkdirCacheJson =
    p.workdirCacheJson === undefined
      ? (current.workdirCacheJson as string | null)
      : p.workdirCacheJson
  if (targetType === 'local_path') {
    if (
      !targetComputerId ||
      !targetLocalPath ||
      targetGitUrl ||
      targetSubdirectory ||
      targetAllowInitScript ||
      targetInitSh ||
      targetWorkdirCacheJson
    )
      throw new RpcError(
        'InvalidParams',
        'localPath 代码库需要 computerId 和 localPath，且不能配置 Git 和初始化脚本',
      )
  } else if (targetType === 'git') {
    if (targetLocalPath || !targetGitUrl)
      throw new RpcError('InvalidParams', 'Git 代码库需要填写 gitUrl，且不能填写 localPath')
    const urlError = validateGitUrl(targetGitUrl)
    if (urlError) throw new RpcError('InvalidParams', urlError)
  } else if (
    targetGitUrl ||
    targetLocalPath ||
    targetSubdirectory ||
    targetAllowInitScript ||
    targetInitSh ||
    targetWorkdirCacheJson
  ) {
    throw new RpcError('InvalidParams', '空代码库不能配置 Git、localPath、子目录和初始化脚本')
  }
  if (targetComputerId !== null) await assertComputer(orm, targetComputerId)
  const auditActor = await requireAuditActor(ctx)
  const updated = await orm.transaction(async (tx) => {
    const [row] = await tx
      .update(repos)
      .set({
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(input.localPath !== undefined ? { localPath: input.localPath } : {}),
        ...(input.gitUrl !== undefined ? { gitUrl: input.gitUrl } : {}),
        ...(targetType === 'git'
          ? current.computerId === null && p.computerId === undefined
            ? {}
            : { computerId: null }
          : p.computerId !== undefined
            ? { computerId: p.computerId }
            : {}),
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.ownerUserId !== undefined ? { ownerUserId: p.ownerUserId } : {}),
        ...(p.subdirectory !== undefined ? { subdirectory: p.subdirectory } : {}),
        ...(p.allowInitScript !== undefined ? { allowInitScript: p.allowInitScript } : {}),
        ...(p.initSh !== undefined ? { initSh: p.initSh } : {}),
        ...(p.workdirCacheJson !== undefined ? { workdirCacheJson: p.workdirCacheJson } : {}),
        updatedAt: now(),
      })
      .where(eq(repos.id, p.id))
      .returning()
    if (!row) objectNotFound('repo', p.id)
    const changed = repoUpdateChanges(current, row)
    if (changed)
      await recordAudit(tx, {
        action: 'repo/update',
        targetType: 'repo',
        targetId: row.id,
        targetName: row.name,
        actor: auditActor,
        before: changed.before,
        after: changed.after,
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    return row
  })
  // 写后立即失效可见集缓存：放在事务提交后、后续 await 之前，避免"库已提交、缓存未清"窗口。
  clearRepoVisibilityCache()
  if (changesOwner && currentOwner !== null) ctx.deps.accessChanges.publish([currentOwner])
  const [credentialIdsByRepo, memberMap, owner] = await Promise.all([
    repoCredentialIdsMap(orm, [p.id]),
    repoMembersByRepo(orm, [p.id]),
    resolveRepoOwner(orm, updated.ownerUserId),
  ])
  const agents = await repoAgentsByIds(orm, p.id, numberArray(updated.agentIds))
  return {
    ...repoRow(updated, credentialIdsByRepo.get(p.id) ?? []),
    canManage: actor.isSuperAdmin || (await manageableRepoIds(orm, actor)).has(p.id),
    canGovern: isRepoGovernor(actor, updated.ownerUserId),
    owner,
    members: memberMap.get(p.id) ?? [],
    agents,
  }
}

const repoAddMember: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      repoId: IdSchema,
      userId: IdSchema,
      role: z.enum(['maintainer', 'member']).optional().default('member'),
    }),
    raw,
  )
  const orm = db(ctx)
  const repo = await assertRepo(orm, p.repoId)
  await requireUseRepo(ctx, p.repoId)
  const [user] = await orm
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, p.userId))
    .limit(1)
  if (!user) objectNotFound('user', p.userId)
  const auditActor = await requireAuditActor(ctx)
  const at = now()
  try {
    await orm.transaction(async (tx) => {
      await tx.insert(repoMembers).values({
        repoId: p.repoId,
        userId: p.userId,
        role: p.role,
        createdAt: at,
        updatedAt: at,
      })
      await recordAudit(tx, {
        action: 'repo/addMember',
        targetType: 'repo',
        targetId: p.repoId,
        targetName: String(repo.name),
        actor: auditActor,
        after: { userId: p.userId, role: p.role },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  clearRepoVisibilityCache()
  return { repoId: p.repoId, userId: p.userId, role: p.role }
}

const repoRemoveMember: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ repoId: IdSchema, userId: IdSchema }), raw)
  const orm = db(ctx)
  await assertRepo(orm, p.repoId)
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  if (p.userId === actor.userId) {
    // 成员可自己退出（负责人自退只删成员行，repos.ownerUserId 不变）。
    if (!(await canUseRepo(orm, actor, p.repoId)))
      throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  } else {
    await requireGovernRepo(ctx, p.repoId)
    await assertHumanOrPrivileged(ctx)
  }
  const result = await ctx.deps.committedChanges.transaction(orm, async (tx, changes) => {
    // 锁 Repo 行，与 repo/addAgent|removeAgent 的 agentIds read-modify-write 串行，避免丢写。
    const [locked] = await tx.select().from(repos).where(eq(repos.id, p.repoId)).for('update')
    if (!locked || locked.repoType === 'systemTest' || locked.deletedAt !== null)
      objectNotFound('repo', p.repoId)
    const deleted = await tx
      .delete(repoMembers)
      .where(and(eq(repoMembers.repoId, p.repoId), eq(repoMembers.userId, p.userId)))
      .returning({ id: repoMembers.id, role: repoMembers.role })
    if (deleted.length > 0)
      await recordAudit(tx, {
        action: 'repo/removeMember',
        targetType: 'repo',
        targetId: p.repoId,
        targetName: String(locked.name),
        actor: auditActor,
        before: { userId: p.userId, role: deleted[0]?.role ?? null },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    // 成员被移除后，其名下 Agent 不再属于本库；负责人自退仍是成员（ownerUserId 不变），豁免。
    const ownerSelfExit = Number(locked.ownerUserId) === p.userId
    const removedMember = deleted.length > 0 && !ownerSelfExit
    if (removedMember) {
      const owned = await tx
        .select({ id: agents.id })
        .from(agents)
        .innerJoin(computers, eq(computers.id, agents.computerId))
        .where(eq(computers.ownerUserId, p.userId))
      const ownedIds = new Set(owned.map((row) => Number(row.id)))
      const current = numberArray(locked.agentIds)
      const next = current.filter((id) => !ownedIds.has(id))
      if (next.length !== current.length)
        await tx
          .update(repos)
          .set({ agentIds: next, updatedAt: now() })
          .where(eq(repos.id, p.repoId))
    }
    // 撤权级联：清该用户 Agent 在本库开放 Task 的引用并结束相关 Session（best-effort 停止在提交后）。
    const revocation = removedMember
      ? await revokeUserFromOpenTasks(tx, changes, {
          userId: p.userId,
          at: now(),
          repoIds: [p.repoId],
        })
      : { taskIds: [], sessionIds: [] }
    return {
      removed: deleted.length > 0,
      revokedUserId: removedMember ? p.userId : null,
      ...revocation,
    }
  })
  if (result.revokedUserId !== null) ctx.deps.accessChanges.publish([result.revokedUserId])
  clearRepoVisibilityCache()
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  for (const sessionId of result.sessionIds) ctx.deps.coordinator.enqueueSession(sessionId)
  return { removed: result.removed }
}

const repoAddAgent: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ repoId: IdSchema, agentId: IdSchema }), raw)
  const orm = db(ctx)
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  try {
    const added = await orm.transaction(async (tx) => {
      // 锁定 Repo 行，串行化并发的 read-modify-write，避免丢写。
      const [repo] = await tx.select().from(repos).where(eq(repos.id, p.repoId)).for('update')
      if (!repo || repo.repoType === 'systemTest' || repo.deletedAt !== null)
        objectNotFound('repo', p.repoId)
      // 成员级；只能加自己的 Agent（超管不受限）——Agent 是个人的资源。
      if (!(await canUseRepo(tx, actor, p.repoId)))
        throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
      await assertUsableRepoAgent(tx, p.agentId)
      if (!actor.isSuperAdmin) {
        const [owner] = await tx
          .select({ ownerUserId: computers.ownerUserId })
          .from(agents)
          .innerJoin(computers, eq(computers.id, agents.computerId))
          .where(eq(agents.id, p.agentId))
          .limit(1)
        if (!owner || Number(owner.ownerUserId) !== actor.userId)
          throw new RpcError('PermissionDenied', '只能将自己的智能体加入代码库')
      }
      const current = numberArray(repo.agentIds)
      const added = !current.includes(p.agentId)
      const next = [...new Set([...current, p.agentId])].sort((a, b) => a - b)
      const changed =
        next.length !== current.length || next.some((value, index) => value !== current[index])
      if (changed)
        await tx
          .update(repos)
          .set({ agentIds: next, updatedAt: now() })
          .where(eq(repos.id, p.repoId))
      if (added)
        await recordAudit(tx, {
          action: 'repo/addAgent',
          targetType: 'repo',
          targetId: p.repoId,
          targetName: String(repo.name),
          actor: auditActor,
          after: { agentId: p.agentId },
          sourceIp: ctx.sourceIp ?? null,
          requestId: ctx.requestId,
        })
      return added
    })
    return { repoId: p.repoId, agentId: p.agentId, added }
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const repoRemoveAgent: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ repoId: IdSchema, agentId: IdSchema }), raw)
  const orm = db(ctx)
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  try {
    const removed = await orm.transaction(async (tx) => {
      const [repo] = await tx.select().from(repos).where(eq(repos.id, p.repoId)).for('update')
      if (!repo || repo.repoType === 'systemTest' || repo.deletedAt !== null)
        objectNotFound('repo', p.repoId)
      // 移除自己的 Agent = 成员自助；移除他人 = 负责人治理（Agent 不替人拍板）。
      const [owner] = await tx
        .select({ ownerUserId: computers.ownerUserId })
        .from(agents)
        .innerJoin(computers, eq(computers.id, agents.computerId))
        .where(eq(agents.id, p.agentId))
        .limit(1)
      const isOwn = owner !== undefined && Number(owner.ownerUserId) === actor.userId
      if (isOwn) {
        if (!(await canUseRepo(tx, actor, p.repoId)))
          throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
      } else {
        if (!(await canGovernRepo(orm, actor, p.repoId)))
          throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
        await assertHumanOrPrivileged(ctx)
      }
      const current = numberArray(repo.agentIds)
      if (!current.includes(p.agentId)) return false
      const next = current.filter((id) => id !== p.agentId)
      await tx.update(repos).set({ agentIds: next, updatedAt: now() }).where(eq(repos.id, p.repoId))
      await recordAudit(tx, {
        action: 'repo/removeAgent',
        targetType: 'repo',
        targetId: p.repoId,
        targetName: String(repo.name),
        actor: auditActor,
        before: { agentId: p.agentId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return true
    })
    return { repoId: p.repoId, agentId: p.agentId, removed }
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const repoSetCredentialAutoMaterialize: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ repoId: IdSchema, credentialId: IdSchema, enabled: z.boolean() }), raw)
  const orm = db(ctx)
  const repo = await assertRepo(orm, p.repoId)
  await requireUseRepo(ctx, p.repoId)
  await assertHumanOrPrivileged(ctx)
  const [row] = await orm
    .select({ id: credentialRepos.id, autoMaterialize: credentialRepos.autoMaterialize })
    .from(credentialRepos)
    .where(
      and(eq(credentialRepos.repoId, p.repoId), eq(credentialRepos.credentialId, p.credentialId)),
    )
    .limit(1)
  if (!row) throw new RpcError('InvalidParams', '该凭证没有用于此代码库')
  if (p.enabled === true) {
    const [credential] = await orm
      .select({ repoId: credentials.repoId })
      .from(credentials)
      .where(eq(credentials.id, p.credentialId))
      .limit(1)
    if (credential && credential.repoId !== null) {
      const [ownerRepo] = await orm
        .select({ deletedAt: repos.deletedAt })
        .from(repos)
        .where(eq(repos.id, Number(credential.repoId)))
        .limit(1)
      if (!ownerRepo || ownerRepo.deletedAt !== null)
        throw new RpcError('PermissionDenied', '该凭证已冻结，无法自动带上')
    }
  }
  const auditActor = await requireAuditActor(ctx)
  await orm.transaction(async (tx) => {
    await tx
      .update(credentialRepos)
      .set({ autoMaterialize: p.enabled, updatedAt: now() })
      .where(eq(credentialRepos.id, row.id))
    if (row.autoMaterialize !== p.enabled)
      await recordAudit(tx, {
        action: 'repo/setCredentialAutoMaterialize',
        targetType: 'repo',
        targetId: p.repoId,
        targetName: String(repo.name),
        actor: auditActor,
        before: { credentialId: p.credentialId, autoMaterialize: row.autoMaterialize },
        after: { credentialId: p.credentialId, autoMaterialize: p.enabled },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
  })
  return { repoId: p.repoId, credentialId: p.credentialId, enabled: p.enabled }
}

const repoRemoveCredentialShare: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ repoId: IdSchema, credentialId: IdSchema }), raw)
  const orm = db(ctx)
  const repo = await assertRepo(orm, p.repoId)
  await requireUseRepo(ctx, p.repoId)
  await assertHumanOrPrivileged(ctx)
  const [credential] = await orm
    .select({ repoId: credentials.repoId })
    .from(credentials)
    .where(eq(credentials.id, p.credentialId))
    .limit(1)
  if (!credential || credential.repoId === null) objectNotFound('credential', p.credentialId)
  if (Number(credential.repoId) === p.repoId)
    throw new RpcError('InvalidParams', '负责库不能移除自己；如需删除请删除凭证')
  const auditActor = await requireAuditActor(ctx)
  const removed = await orm.transaction(async (tx) => {
    const deleted = await tx
      .delete(credentialRepos)
      .where(
        and(eq(credentialRepos.credentialId, p.credentialId), eq(credentialRepos.repoId, p.repoId)),
      )
      .returning({ id: credentialRepos.id })
    if (deleted.length > 0)
      await recordAudit(tx, {
        action: 'repo/removeCredentialShare',
        targetType: 'repo',
        targetId: p.repoId,
        targetName: String(repo.name),
        actor: auditActor,
        before: { credentialId: p.credentialId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
    return deleted
  })
  return { repoId: p.repoId, credentialId: p.credentialId, removed: removed.length > 0 }
}

const repoDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  await requireGovernRepo(ctx, p.id)
  await assertHumanOrPrivileged(ctx)
  const auditActor = await requireAuditActor(ctx)
  const author = await Promise.resolve(resolveRequestAuthor(ctx))
  const at = Date.now()
  let result: {
    taskIds: number[]
    affectedInTx: number[]
  }
  try {
    result = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
      const [repo] = await tx.select().from(repos).where(eq(repos.id, p.id)).for('update')
      if (!repo || repo.repoType === 'systemTest' || repo.deletedAt !== null)
        objectNotFound('repo', p.id)
      // 事务内成员快照兜底（提交后成员不可再增，仍以提交后读为准）
      const affectedInTx = [...(await repoMemberUserIds(tx, p.id))]
      const openTasks = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.repoId, p.id), eq(tasks.status, 'open')))
      for (const task of openTasks) {
        await lockTaskRows(tx, [task.id])
        await deleteTaskCredentials(tx, task.id, at)
      }
      for (const task of openTasks) {
        await closeTaskAndChainRecurring(tx, changes, task.id, at, author, true)
      }
      const [deleted] = await tx
        .update(repos)
        .set({ name: `${repo.name} #${repo.id}`, deletedAt: at, updatedAt: at })
        .where(and(eq(repos.id, p.id), isNull(repos.deletedAt)))
        .returning()
      if (!deleted) objectNotFound('repo', p.id)
      await recordAudit(tx, {
        action: 'repo/delete',
        targetType: 'repo',
        targetId: repo.id,
        targetName: repo.name,
        actor: auditActor,
        before: { name: repo.name, ownerUserId: repo.ownerUserId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      // 删库后其拥有/被共享的凭证都不再对该库可用；清掉指向它的访问行，冻结由 repos.deletedAt 派生。
      await tx.delete(credentialRepos).where(eq(credentialRepos.repoId, p.id))
      return {
        taskIds: openTasks.map((task) => task.id),
        affectedInTx,
      }
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  // 软删=失权：先失效可见集缓存（提交后、后续 await 前），避免清缓存前的 await 窗口读到旧权限。
  clearRepoVisibilityCache()
  // 通知 WS 关闭受影响用户的连接（复用 AUTH-02 AccessChanges）
  let affectedPost: number[] = []
  try {
    affectedPost = [...(await repoMemberUserIds(ctx.deps.db.orm, p.id))]
  } catch (error) {
    console.error('[repo/delete] member read for access change failed', { repoId: p.id, error })
  }
  ctx.deps.accessChanges.publish([...new Set([...result.affectedInTx, ...affectedPost])])
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  return { deleted: true }
}

export function registerRepoRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'repo/create': repoCreate,
    'repo/list': repoList,
    'repo/get': repoGet,
    'repo/update': repoUpdate,
    'repo/delete': repoDelete,
    'repo/addMember': repoAddMember,
    'repo/removeMember': repoRemoveMember,
    'repo/addAgent': repoAddAgent,
    'repo/removeAgent': repoRemoveAgent,
    'repo/removeCredentialShare': repoRemoveCredentialShare,
    'repo/setCredentialAutoMaterialize': repoSetCredentialAutoMaterialize,
    'repo/setPinned': repoSetPinned,
  }))
    register(method, handler)
}
