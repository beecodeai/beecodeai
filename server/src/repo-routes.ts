import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { type AuditFields, type AuditScalar, recordAudit, requireAuditActor } from './audit.js'
import {
  assertComputer,
  assertRepo,
  sql as db,
  IdSchema,
  NameSchema,
  stamp as now,
  objectNotFound,
  parse,
  type Register,
  repoRow,
} from './business-shared.js'
import { agents, computers, repos, sessions, tasks, teams, users } from './db/schema.js'
import { convergeRepoNow } from './gitea-converge-runner.js'
import { GiteaOrgError } from './gitea-org.js'
import { GITEA_PUSH_MIRROR_BUDGET_MS, pushMirrorRpcError } from './gitea-push-mirror-contract.js'
import { acquireRepoMirrorLock } from './gitea-push-mirror-lock.js'
import {
  addRepoPushMirror,
  deleteRepoPushMirror,
  readRepoPushMirrorView,
  startRepoPushMirrorSync,
} from './gitea-push-mirror-repo.js'
import { stopPushMirrorsForRepo } from './gitea-push-mirror-stop.js'
import { GITEA_SYNC_BUDGET_MS, GiteaRepoError } from './gitea-repo.js'
import { preflightBuiltinGitea } from './gitea-sync.js'
import { enqueueGiteaSync } from './gitea-sync-outbox.js'
import { mapPostgresError, mapRepoNameConflict } from './postgres-errors.js'
import { closeTaskAndChainRecurring } from './recurring-task.js'
import {
  canGovernRepo,
  canGovernTeam,
  canReadTeam,
  canUseRepo,
  clearRepoVisibilityCache,
  isTaskOwnerCandidate,
  requireRepoReadActor,
  resolveRepoReadActor,
  teamMemberUserIds,
  teamPermissionDenied,
  visibleRepoIds,
} from './repo-visibility.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { enqueueRepoSearchRefresh } from './search/search-outbox.js'
import { deleteTaskCredentials } from './task-credentials.js'
import { lockTaskRows } from './task-events.js'

function validateGitUrl(url: string): string | null {
  if (url.startsWith('-')) return `gitUrl 不能以 "-" 开头：${url}`
  if (url.startsWith('/')) return null
  const allowedSchemes = ['https://', 'http://', 'git@', 'ssh://', 'git://', 'file://']
  if (!allowedSchemes.some((scheme) => url.startsWith(scheme)))
    return `不支持的 gitUrl 格式，允许：${allowedSchemes.join(', ')}，或绝对路径`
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

function throwGiteaError(error: unknown): never {
  if (error instanceof GiteaOrgError || error instanceof GiteaRepoError)
    throw new RpcError(error.code, error.message)
  throw error
}

function normalizeRepoText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

const INVALID_BRANCH_CHARS = '~^:?*[\\'

function normalizeBranch(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined
  const branch = (value ?? '').trim()
  if (branch === '') return 'main'
  const error = validateBranchName(branch)
  if (error) throw new RpcError('InvalidParams', error)
  return branch
}

function validateBranchName(branch: string): string | null {
  if (branch.startsWith('-')) return `分支名不能以 "-" 开头：${branch}`
  if (branch === 'HEAD') return '分支名不能是 HEAD'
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
  'teamId',
  'computerId',
  'localPath',
  'branch',
  'description',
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

async function _requireUseRepo(ctx: Parameters<RpcHandler>[0], repoId: number) {
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (!(await canUseRepo(db(ctx), actor, repoId)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  return actor
}

async function teamNameOf(
  dbHandle: Parameters<RpcHandler>[0]['deps']['db']['orm'],
  teamId: number,
) {
  const [row] = await dbHandle
    .select({ name: teams.name })
    .from(teams)
    .where(eq(teams.id, teamId))
    .limit(1)
  return row?.name === undefined ? null : String(row.name)
}

function repoView(row: Record<string, unknown>, teamName: string | null) {
  return {
    ...repoRow(row),
    teamName,
    initSource: row.initSh === null ? 'repo_file' : 'database',
    workdirCacheSource: row.workdirCacheJson === null ? 'repo_file' : 'database',
  }
}

async function visibleRepoRow(orm: ReturnType<typeof db>, id: number) {
  const [row] = await orm
    .select({
      repo: repos,
      teamName: teams.name,
      teamDeletedAt: teams.deletedAt,
      teamIsSystem: teams.isSystem,
    })
    .from(repos)
    .innerJoin(teams, eq(teams.id, repos.teamId))
    .where(eq(repos.id, id))
    .limit(1)
  if (!row || row.repo.deletedAt !== null || row.teamDeletedAt !== null || row.teamIsSystem)
    objectNotFound('repo', id)
  return row
}

/**
 * 代码库实体通知：客户端据此刷新或移除该库。
 * 删除通知同样必须发出（判定侧不按「库是否已删」过滤），否则其他客户端不会移除条目。
 */
function publishRepoChange(ctx: Parameters<RpcHandler>[0], repoId: number, teamId: number): void {
  ctx.deps.globalEvents.publish({ type: 'repo.updated', repoId, teamId })
}

const repoCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      teamId: IdSchema,
      name: NameSchema,
      repoType: z.enum(['git', 'builtin_gitea', 'local_path', 'empty']).optional().default('git'),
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
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  // 代码库是团队资源：团队成员即可创建，只有团队治理动作才要求负责人。
  if (!(await canReadTeam(orm, actor, p.teamId))) teamPermissionDenied()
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
  } else if (p.repoType === 'builtin_gitea') {
    if (p.gitUrl !== undefined)
      throw new RpcError(
        'InvalidParams',
        '内置 Gitea 的仓库地址由系统生成，创建时不需要填写 gitUrl',
      )
    if (p.branch !== undefined)
      throw new RpcError(
        'InvalidParams',
        '内置 Gitea 的分支由 Gitea 仓库决定，创建时不需要填写 branch',
      )
    if (input.localPath) throw new RpcError('InvalidParams', '内置 Gitea 代码库不使用本地路径')
    if (p.computerId !== undefined && p.computerId !== null)
      throw new RpcError('InvalidParams', '内置 Gitea 代码库不使用电脑')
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
  const isBuiltin = p.repoType === 'builtin_gitea'
  // 20s 预算从预检第一个 Gitea 请求开始；预检失败（配置 / 令牌）不落库。
  const deadline = Date.now() + GITEA_SYNC_BUDGET_MS
  if (isBuiltin) {
    try {
      await preflightBuiltinGitea(orm, ctx.deps.secretBox, deadline)
    } catch (error) {
      throwGiteaError(error)
    }
  }
  const auditActor = await requireAuditActor(ctx)
  const time = now()
  try {
    const created = await orm.transaction(async (tx) => {
      // 锁序：团队 → 库（新行）。事务外只有 canReadTeam，挡不住「团队正在被删除」；在这里锁团队
      // 并复核未软删，避免库挂到已删团队下（库和它的任务会从所有列表消失）。
      const [createTeam] = await tx
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.id, p.teamId), isNull(teams.deletedAt)))
        .for('update')
      if (!createTeam) teamPermissionDenied()
      const [row] = await tx
        .insert(repos)
        .values({
          teamId: p.teamId,
          name: p.name,
          repoType: p.repoType,
          computerId: p.repoType === 'git' || isBuiltin ? null : (p.computerId ?? null),
          gitUrl: isBuiltin ? null : (input.gitUrl ?? null),
          branch: isBuiltin ? 'main' : (input.branch ?? 'main'),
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
        after: { name: row.name, repoType: row.repoType, teamId: row.teamId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      // 生命周期变更在事务内登记：提交后崩溃/失败由 worker 接手（P1）。
      if (isBuiltin) await enqueueGiteaSync(tx, 'repo', row.id)
      return row
    })
    clearRepoVisibilityCache()
    publishRepoChange(ctx, Number(created.id), Number(created.teamId))
    let finalRow = created
    let pendingUserIds: number[] = []
    if (isBuiltin) {
      const result = await convergeRepoNow(orm, ctx.deps.secretBox, created.id, { deadline })
      pendingUserIds = result.pendingUserIds
      const [fresh] = await orm.select().from(repos).where(eq(repos.id, created.id)).limit(1)
      if (fresh) finalRow = fresh
    }
    const teamName = await teamNameOf(orm, p.teamId)
    return {
      ...repoView(finalRow, teamName),
      ...(isBuiltin ? { giteaPendingUserIds: pendingUserIds } : {}),
    }
  } catch (error) {
    throw mapRepoNameConflict(error)
  }
}

const repoList: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ teamId: IdSchema.optional() }), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  const visible = [...(await visibleRepoIds(orm, actor))]
  if (visible.length === 0) return { items: [] }
  const rows = await orm
    .select({ repo: repos, teamName: teams.name })
    .from(repos)
    .innerJoin(teams, eq(teams.id, repos.teamId))
    .where(
      and(
        isNull(repos.deletedAt),
        inArray(repos.id, visible),
        eq(teams.isSystem, false),
        p.teamId === undefined ? sql`true` : eq(repos.teamId, p.teamId),
      ),
    )
    // 未归档在前（false < true），归档项统一排到本团队最后
    .orderBy(
      sql`${repos.archivedAt} IS NOT NULL`,
      sql`${repos.pinnedAt} DESC NULLS LAST`,
      asc(sql`lower(${repos.name})`),
      asc(repos.id),
    )
  return {
    items: rows.map((row) =>
      repoView(
        row.repo as unknown as Record<string, unknown>,
        row.teamName === null ? null : String(row.teamName),
      ),
    ),
  }
}

const repoGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const orm = db(ctx)
  await requireRepoReadActor(ctx)
  const row = await visibleRepoRow(orm, p.id)
  return repoView(row.repo, String(row.teamName))
}

const repoSetPinned: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, pinned: z.boolean() }), raw)
  const actor = await requireRepoReadActor(ctx)
  if (!ctx.humanPrincipal) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  const orm = db(ctx)
  await assertRepo(orm, p.id)
  if (!(await canUseRepo(orm, actor, p.id)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  const [current] = await orm
    .select({ pinnedAt: repos.pinnedAt, teamId: repos.teamId })
    .from(repos)
    .where(eq(repos.id, p.id))
    .limit(1)
  if ((p.pinned && current?.pinnedAt != null) || (!p.pinned && current?.pinnedAt == null))
    return { id: p.id, pinnedAt: current?.pinnedAt == null ? null : Number(current.pinnedAt) }
  const at = now()
  const [row] = await orm
    .update(repos)
    .set({ pinnedAt: p.pinned ? at : null, updatedAt: at })
    .where(eq(repos.id, p.id))
    .returning({ pinnedAt: repos.pinnedAt })
  if (current) publishRepoChange(ctx, Number(p.id), Number(current.teamId))
  return { id: p.id, pinnedAt: row?.pinnedAt == null ? null : Number(row.pinnedAt) }
}

const repoSetArchived: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, archived: z.boolean() }), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  await visibleRepoRow(orm, p.id)
  // 归档改变的是整个团队「还能不能在这个库上开新任务」：与删除、换团队同一档治理动作。
  if (!(await canGovernRepo(orm, actor, p.id)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  const auditActor = await requireAuditActor(ctx)
  const at = now()
  const archiveEvent: { value: { repoId: number; teamId: number } | null } = { value: null }
  const result = await orm.transaction(async (tx) => {
    // 不加行锁：把「当前不是目标状态」直接写进 UPDATE 谓词，并发时只有一个请求真正写入并写审计。
    const [row] = await tx
      .update(repos)
      .set({
        archivedAt: p.archived ? at : null,
        // 归档项不再占置顶位；恢复后不自动置顶。
        ...(p.archived ? { pinnedAt: null } : {}),
        updatedAt: at,
      })
      .where(
        and(
          eq(repos.id, p.id),
          p.archived ? isNull(repos.archivedAt) : isNotNull(repos.archivedAt),
        ),
      )
      .returning({
        name: repos.name,
        teamId: repos.teamId,
        archivedAt: repos.archivedAt,
        pinnedAt: repos.pinnedAt,
      })
    if (!row) {
      // 未命中：不存在/已删除，或者已经是目标状态（重复点击、并发赢家已写）→ 读回现值按「无需更新」返回。
      const [current] = await tx.select().from(repos).where(eq(repos.id, p.id)).limit(1)
      if (!current || current.deletedAt !== null) objectNotFound('repo', p.id)
      return {
        archivedAt: current.archivedAt === null ? null : Number(current.archivedAt),
        pinnedAt: current.pinnedAt === null ? null : Number(current.pinnedAt),
      }
    }
    await recordAudit(tx, {
      action: 'repo/setArchived',
      targetType: 'repo',
      targetId: p.id,
      targetName: row.name,
      actor: auditActor,
      // 谓词保证写之前一定是反状态，所以 before 是 after 的反面，不需要先读一次。
      before: { archived: !p.archived },
      after: { archived: p.archived },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    archiveEvent.value = { repoId: p.id, teamId: Number(row.teamId) }
    return {
      archivedAt: row.archivedAt === null ? null : Number(row.archivedAt),
      pinnedAt: row.pinnedAt === null ? null : Number(row.pinnedAt),
    }
  })
  if (archiveEvent.value)
    publishRepoChange(ctx, archiveEvent.value.repoId, archiveEvent.value.teamId)
  return { id: p.id, ...result }
}

const repoUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      name: NameSchema.optional(),
      teamId: IdSchema.optional(),
      repoType: z.enum(['git', 'builtin_gitea', 'local_path', 'empty']).optional(),
      computerId: IdSchema.nullable().optional(),
      localPath: z.string().nullable().optional(),
      gitUrl: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allowInitScript: z.boolean().optional(),
      initSh: z.string().nullable().optional(),
      workdirCacheJson: z.string().nullable().optional(),
    }),
    raw,
  )
  const orm = db(ctx)
  const current = (await visibleRepoRow(orm, p.id)).repo
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (p.repoType !== undefined && p.repoType !== current.repoType)
    throw new RpcError('ImmutableField', '代码库类型不能修改')
  const currentTeamId = Number(current.teamId)
  const nextTeamId = p.teamId ?? currentTeamId
  const changesTeam = p.teamId !== undefined && p.teamId !== currentTeamId
  let oldTeamMembers = new Set<number>()
  if (changesTeam) {
    // 迁移代码库是治理动作：当前团队负责人 + 目标团队负责人。
    if (!(await canGovernRepo(orm, actor, p.id)))
      throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
    if (!ctx.humanPrincipal && actor.privileged !== true)
      throw new RpcError('PermissionDenied', '该操作需要用户成员或特权执行者')
    if (!(await canGovernTeam(orm, actor, nextTeamId))) teamPermissionDenied()
    const [target] = await orm
      .select({ id: teams.id, isSystem: teams.isSystem })
      .from(teams)
      .where(and(eq(teams.id, nextTeamId), isNull(teams.deletedAt)))
      .limit(1)
    if (!target || target.isSystem) teamPermissionDenied()
    oldTeamMembers = await teamMemberUserIds(orm, currentTeamId)
  } else if (!(await canUseRepo(orm, actor, p.id))) {
    // 普通编辑（名称/描述/Git/本地路径/初始化）团队成员即可。
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  }
  const input = normalizeRepoInput(p)
  const targetType = String(current.repoType)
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
  const isBuiltin = targetType === 'builtin_gitea'
  if (isBuiltin) {
    // 按「字段存在」拒绝：gitUrl 即使是 null / '' 也会把可用库写成不可用状态。
    if (p.gitUrl !== undefined)
      throw new RpcError('InvalidParams', '内置 Gitea 的仓库地址由系统生成，不能修改')
    if (p.localPath !== undefined && p.localPath !== null && p.localPath.trim() !== '')
      throw new RpcError('InvalidParams', '内置 Gitea 代码库不使用本地路径')
    if (p.computerId !== undefined && p.computerId !== null)
      throw new RpcError('InvalidParams', '内置 Gitea 代码库不使用电脑')
  }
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
  } else if (isBuiltin) {
    if (targetLocalPath) throw new RpcError('InvalidParams', '内置 Gitea 代码库不使用本地路径')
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
  let movedTaskCount = 0
  let activeSessionCount = 0
  let detachedAgentCount = 0
  let targetTeamName: string | null = null
  // 不再取进程内镜锁：改名/换团队只依赖事务行锁；镜像操作按 repo id 定位，不按名。
  let repoOutboxRevision: number | null = null
  const updated = await orm
    .transaction(async (tx) => {
      const [lockedRepo] = await tx.select().from(repos).where(eq(repos.id, p.id)).for('update')
      if (!lockedRepo || lockedRepo.deletedAt !== null) objectNotFound('repo', p.id)
      // 并发改名/换团队以锁内行为准，不用事务前快照。
      const lockedNameChanged = p.name !== undefined && p.name !== String(lockedRepo.name)
      const lockedTeamChanged = p.teamId !== undefined && p.teamId !== Number(lockedRepo.teamId)
      // 请求带的是锁前读到的旧值（basic tab 每次保存都会回传 name）：期间已有并发改名/
      // 换团队提交时，不能把旧值写回去（lost update）；保留锁内值，交给 outbox 收敛。
      const staleNameEcho =
        p.name !== undefined &&
        p.name === String(current.name) &&
        String(lockedRepo.name) !== p.name
      const staleTeamEcho =
        p.teamId !== undefined &&
        p.teamId === currentTeamId &&
        Number(lockedRepo.teamId) !== currentTeamId
      const effectiveNameChanged = lockedNameChanged && !staleNameEcho
      const effectiveTeamChanged = lockedTeamChanged && !staleTeamEcho
      if (changesTeam && !staleTeamEcho) {
        // 锁序：库 → 团队（ADR 全局顺序）。「库进入团队」在这里发生，必须在动任务/会话之前拿到
        // 目标团队锁；若等写库之前才取，顺序变成「库 → 任务 → 会话 → 团队」，与
        // team/removeMember（团队 → 任务）成环。事务外只校验过一次，这里按锁内状态复核。
        const [transferTeam] = await tx
          .select({ id: teams.id, isSystem: teams.isSystem })
          .from(teams)
          .where(and(eq(teams.id, nextTeamId), isNull(teams.deletedAt)))
          .for('update')
        if (!transferTeam || transferTeam.isSystem) teamPermissionDenied()
        const openTasks = await tx
          .select({ id: tasks.id, title: tasks.title, ownerUserId: tasks.ownerUserId })
          .from(tasks)
          .where(and(eq(tasks.repoId, p.id), eq(tasks.status, 'open')))
          .orderBy(asc(tasks.id))
        // 先按 id 升序锁住该库的开放任务（ADR-004「任务 ↔ 任务按 id 升序」）：
        // 下面的 `UPDATE tasks SET "teamId" = ...` 会按执行计划（updatedAt 索引）拿行锁，
        // 与撤权/删 Agent 的 `ORDER BY tasks.id FOR UPDATE` 方向相反时会 40P01。
        await lockTaskRows(
          tx,
          openTasks.map((task) => task.id),
        )
        // 迁移的是该库全部任务（含已关闭）；openTasks 只用于负责人前置校验
        const [taskCountRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(tasks)
          .where(eq(tasks.repoId, p.id))
        const missing: Array<{
          id: number
          title: string
          ownerUserId: number
          ownerDisplayName: string
        }> = []
        for (const task of openTasks) {
          const owner = task.ownerUserId === null ? null : Number(task.ownerUserId)
          if (owner !== null && !(await isTaskOwnerCandidate(tx, nextTeamId, owner))) {
            const [user] = await tx
              .select({ displayName: users.displayName })
              .from(users)
              .where(eq(users.id, owner))
              .limit(1)
            missing.push({
              id: Number(task.id),
              title: String(task.title),
              ownerUserId: owner,
              ownerDisplayName:
                user?.displayName === undefined ? '未知用户' : String(user.displayName),
            })
          }
        }
        if (missing.length > 0)
          throw new RpcError('TaskOwnerNotInTeam', '有开放任务的负责人不在目标团队', {
            teamId: nextTeamId,
            total: missing.length,
            tasks: missing.slice(0, 20),
          })
        const targetMembers = await teamMemberUserIds(tx, nextTeamId)
        const assignedAgentIds = new Set<number>()
        for (const task of openTasks) {
          const [row] = await tx
            .select({ agentIds: tasks.agentIds, pausedAgentIds: tasks.pausedAgentIds })
            .from(tasks)
            .where(eq(tasks.id, task.id))
            .limit(1)
          for (const id of [...(row?.agentIds ?? []), ...(row?.pausedAgentIds ?? [])])
            assignedAgentIds.add(Number(id))
        }
        if (assignedAgentIds.size > 0) {
          const agentRows = await tx
            .select({ ownerUserId: computers.ownerUserId })
            .from(agents)
            .innerJoin(computers, eq(computers.id, agents.computerId))
            .where(
              and(
                inArray(agents.id, [...assignedAgentIds]),
                isNull(agents.deletedAt),
                isNull(computers.deletedAt),
              ),
            )
          detachedAgentCount = new Set(
            agentRows
              .map((row) => Number(row.ownerUserId))
              .filter((owner) => !targetMembers.has(owner)),
          ).size
        }
        const [sessionRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(sessions)
          .innerJoin(tasks, eq(tasks.id, sessions.taskId))
          .where(and(eq(tasks.repoId, p.id), eq(sessions.desiredState, 'active')))
        activeSessionCount = Number(sessionRow?.count ?? 0)
        await tx.update(tasks).set({ teamId: nextTeamId }).where(eq(tasks.repoId, p.id))
        // 会话的 teamId 是库内任务归属的冗余副本，必须跟着走：否则库换团队后，
        // 旧团队成员 HTTP 已读不到（403），却仍会收到该库会话的全局事件——
        // 正是本任务要关掉的「HTTP 拒绝、WS 仍泄露」。
        await tx.execute(sql`
          UPDATE "sessions" SET "teamId" = ${nextTeamId}
          WHERE "taskId" IN (SELECT "id" FROM "tasks" WHERE "repoId" = ${p.id})
        `)
        movedTaskCount = Number(taskCountRow?.count ?? 0)
        await enqueueRepoSearchRefresh(tx, p.id, now())
        targetTeamName = await teamNameOf(tx, nextTeamId)
      }
      const [row] = await tx
        .update(repos)
        .set({
          ...(effectiveNameChanged ? { name: p.name } : {}),
          ...(effectiveTeamChanged ? { teamId: nextTeamId } : {}),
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
      // 只有值真的变了才登记：basic tab 每次保存都带 name，值不变时不能登记/同步。
      // 并发回传的旧值被丢弃时也要登记：确保 Gitea 收敛到锁内（并发提交后的）最新值。
      if (
        row.repoType === 'builtin_gitea' &&
        (effectiveNameChanged || effectiveTeamChanged || staleNameEcho || staleTeamEcho)
      )
        repoOutboxRevision = await enqueueGiteaSync(tx, 'repo', p.id)
      return row
    })
    .catch((error: unknown) => {
      throw mapRepoNameConflict(error)
    })
  clearRepoVisibilityCache()
  publishRepoChange(ctx, Number(updated.id), Number(updated.teamId))
  // 换团队时旧团队成员也要收到，否则他们的仓库列表会一直留着这一条。
  if (changesTeam) publishRepoChange(ctx, Number(updated.id), currentTeamId)
  if (changesTeam) ctx.deps.accessChanges.publish([...oldTeamMembers])
  let final = updated
  let pendingUserIds: number[] = []
  let syncRan = false
  if (repoOutboxRevision !== null) {
    // 改名 / 换团队：DB 已提交，再按 id 收敛 Gitea；失败只写 giteaSyncError，不回滚。
    syncRan = true
    const deadline = Date.now() + GITEA_SYNC_BUDGET_MS
    const result = await convergeRepoNow(orm, ctx.deps.secretBox, p.id, { deadline })
    pendingUserIds = result.pendingUserIds
    const [fresh] = await orm.select().from(repos).where(eq(repos.id, p.id)).limit(1)
    if (fresh) final = fresh
  }
  const [team] = await orm
    .select({ name: teams.name })
    .from(teams)
    .where(eq(teams.id, Number(final.teamId)))
    .limit(1)
  return {
    ...repoView(final, team?.name === undefined ? targetTeamName : String(team.name)),
    movedTaskCount,
    activeSessionCount,
    detachedAgentCount,
    ...(syncRan ? { giteaPendingUserIds: pendingUserIds } : {}),
  }
}

const repoProvision: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({ id: IdSchema, recreateMissing: z.boolean().optional().default(false) }),
    raw,
  )
  const orm = db(ctx)
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  const row = await visibleRepoRow(orm, p.id)
  if (row.repo.repoType !== 'builtin_gitea')
    throw new RpcError('InvalidParams', '只有内置 Gitea 代码库可以重试创建')
  if (!(await canUseRepo(orm, actor, p.id)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  const auditActor = await requireAuditActor(ctx)
  const deadline = Date.now() + GITEA_SYNC_BUDGET_MS
  // 手动重试也先登记：这次收敛有可比较的 revision，失败留给 worker。
  await enqueueGiteaSync(orm, 'repo', p.id, {})
  const result = await convergeRepoNow(orm, ctx.deps.secretBox, p.id, {
    deadline,
    recreateMissing: p.recreateMissing,
    audit: { actor: auditActor, ctx },
  })
  const [fresh] = await orm.select().from(repos).where(eq(repos.id, p.id)).limit(1)
  const final = fresh ?? row.repo
  return {
    ...repoView(final, String(row.teamName)),
    giteaErrorCode: result.errorCode,
    giteaPendingUserIds: result.pendingUserIds,
  }
}

async function requireMirrorRepo(ctx: Parameters<RpcHandler>[0], repoId: number) {
  const orm = db(ctx)
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  const row = await visibleRepoRow(orm, repoId)
  if (row.repo.repoType !== 'builtin_gitea')
    throw new RpcError('InvalidParams', '只有内置 Gitea 代码库支持代码同步')
  // 代码同步是成员可用的配置动作：只要能使用该代码库即可；要求人类或特权由 METHOD_POLICY 的 gate 表达。
  if (!(await canUseRepo(orm, actor, repoId)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  return row.repo
}

const repoPushMirrorGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ repoId: IdSchema }), raw)
  const repo = await requireMirrorRepo(ctx, p.repoId)
  try {
    return await readRepoPushMirrorView({
      orm: db(ctx),
      box: ctx.deps.secretBox,
      repo,
    })
  } catch (error) {
    throw pushMirrorRpcError(error)
  }
}

const repoPushMirrorAdd: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      repoId: IdSchema,
      url: z.string().max(2_000),
      username: z.string().max(200),
      token: z.string().max(4_096),
    }),
    raw,
  )
  const repo = await requireMirrorRepo(ctx, p.repoId)
  const audit = {
    actor: await requireAuditActor(ctx),
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  }
  try {
    return await addRepoPushMirror({
      orm: db(ctx),
      box: ctx.deps.secretBox,
      repo,
      url: p.url,
      username: p.username,
      token: p.token,
      audit,
    })
  } catch (error) {
    throw pushMirrorRpcError(error)
  }
}

const repoPushMirrorDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({ repoId: IdSchema, remoteName: z.string().trim().min(1).max(200) }),
    raw,
  )
  const repo = await requireMirrorRepo(ctx, p.repoId)
  const audit = {
    actor: await requireAuditActor(ctx),
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  }
  try {
    return await deleteRepoPushMirror({
      orm: db(ctx),
      box: ctx.deps.secretBox,
      repo,
      remoteName: p.remoteName,
      audit,
    })
  } catch (error) {
    throw pushMirrorRpcError(error)
  }
}

const repoPushMirrorSync: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ repoId: IdSchema }), raw)
  const repo = await requireMirrorRepo(ctx, p.repoId)
  try {
    return await startRepoPushMirrorSync({
      orm: db(ctx),
      box: ctx.deps.secretBox,
      repo,
    })
  } catch (error) {
    throw pushMirrorRpcError(error)
  }
}

const repoDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const actor = await requireRepoReadActor(ctx)
  const orm = db(ctx)
  await visibleRepoRow(orm, p.id)
  if (!(await canGovernRepo(orm, actor, p.id)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  const auditActor = await requireAuditActor(ctx)
  const author = await Promise.resolve(resolveRequestAuthor(ctx))
  const at = Date.now()
  let result: { taskIds: number[]; affectedInTx: number[]; repoId: number; teamId: number }
  // 停代码同步是 Gitea 网络动作，必须在事务外：主机版只有 1 个数据库连接，事务跨越网络会把它
  // 占住，期间其它请求都要等到连接超时才失败。fail-closed 顺序不变：先停镜像，停失败就抛出，
  // 下面的删除事务根本不会开始。代码同步锁把「停镜像 → 删除」串起来，避免停完之后又有并发的
  // 加镜像把远端加回来。
  const releaseDeleteLock = await acquireRepoMirrorLock(p.id)
  try {
    const [before] = await orm.select().from(repos).where(eq(repos.id, p.id)).limit(1)
    if (!before || before.deletedAt !== null) objectNotFound('repo', p.id)
    if (before.repoType === 'builtin_gitea' && before.giteaRepoName !== null) {
      try {
        await stopPushMirrorsForRepo({
          orm,
          box: ctx.deps.secretBox,
          repo: before,
          deadline: Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS,
          failClosedOnConfig: true,
          // 此刻库还活着（deletedAt 为空）：活库被归档仍然 fail-closed。
          repoDeleted: false,
        })
      } catch (error) {
        throw pushMirrorRpcError(error)
      }
    }
    result = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
      const [repo] = await tx.select().from(repos).where(eq(repos.id, p.id)).for('update')
      if (!repo || repo.deletedAt !== null) objectNotFound('repo', p.id)
      // 停镜像之后库又被改名/重挂 Gitea：停的和要删的不是同一个远端仓库，中止让调用方重试。
      if (repo.giteaRepoName !== before.giteaRepoName)
        throw new RpcError('ObjectModified', '代码库的 Gitea 仓库刚刚发生变化，请重试')
      const affectedInTx = [...(await teamMemberUserIds(tx, Number(repo.teamId)))]
      const openTasks = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.repoId, p.id), eq(tasks.status, 'open')))
      // 一次按 id 升序锁全量任务（lockTaskRows 去重 + 升序）。逐个加锁会按索引顺序
      // （idx_tasks_repo_status_updated_id 的 updatedAt）取锁，与撤权的
      // `ORDER BY tasks.id FOR UPDATE` 方向相反，两边交错时 40P01。
      await lockTaskRows(
        tx,
        openTasks.map((task) => task.id),
      )
      for (const task of openTasks) await deleteTaskCredentials(tx, task.id, at)
      for (const task of openTasks) {
        await closeTaskAndChainRecurring(tx, changes, task.id, at, author, true)
      }
      const [deleted] = await tx
        .update(repos)
        .set({ name: `${repo.name} #${repo.id}`, deletedAt: at, updatedAt: at })
        .where(and(eq(repos.id, p.id), isNull(repos.deletedAt)))
        .returning()
      if (!deleted) objectNotFound('repo', p.id)
      if (
        repo.repoType === 'builtin_gitea' &&
        (repo.giteaRepoId !== null || repo.giteaRepoName !== null)
      )
        await enqueueGiteaSync(tx, 'repo', p.id)
      await recordAudit(tx, {
        action: 'repo/delete',
        targetType: 'repo',
        targetId: repo.id,
        targetName: repo.name,
        actor: auditActor,
        before: { name: repo.name, teamId: repo.teamId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return {
        taskIds: openTasks.map((task) => task.id),
        affectedInTx,
        repoId: Number(deleted.id),
        teamId: Number(deleted.teamId),
      }
    })
    // 删除的远端归档也在这把窄锁内完成，避免「停完镜像又被加回」。
    // 删除已经提交，收敛失败不能反过来把 RPC 报成失败：outbox 行已在事务里写好，
    // 留给 worker 退避重试；后面的缓存失效和删除通知必须照发。
    try {
      await convergeRepoNow(orm, ctx.deps.secretBox, p.id, {
        deadline: Date.now() + GITEA_SYNC_BUDGET_MS,
        acquireMirrorLock: false,
      })
    } catch (error) {
      console.warn('[repo/delete] Gitea 收敛失败，留给 worker 重试', { repoId: p.id, error })
    }
  } catch (error) {
    throw mapPostgresError(error)
  } finally {
    releaseDeleteLock()
  }
  clearRepoVisibilityCache()
  // 删除通知必须发出：其他客户端据此把该库从列表移除（判定侧不按「库是否已删」过滤）。
  publishRepoChange(ctx, result.repoId, result.teamId)
  let affectedPost: number[] = []
  try {
    const [repo] = await ctx.deps.db.orm
      .select({ teamId: repos.teamId })
      .from(repos)
      .where(eq(repos.id, p.id))
      .limit(1)
    if (repo) affectedPost = [...(await teamMemberUserIds(ctx.deps.db.orm, Number(repo.teamId)))]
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
    'repo/provision': repoProvision,
    'repo/setArchived': repoSetArchived,
    'repo/setPinned': repoSetPinned,
    'repo/pushMirrorGet': repoPushMirrorGet,
    'repo/pushMirrorAdd': repoPushMirrorAdd,
    'repo/pushMirrorDelete': repoPushMirrorDelete,
    'repo/pushMirrorSync': repoPushMirrorSync,
  }))
    register(method, handler)
}
