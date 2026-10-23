import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { type AuditFields, type AuditScalar, recordAudit, requireAuditActor } from './audit.js'
import {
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
  repoCredentialIdsMap,
  repoRow,
} from './business-shared.js'
import {
  agents,
  computers,
  credentialRepos,
  credentials,
  repos,
  sessions,
  tasks,
  teams,
  users,
} from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { closeTaskAndChainRecurring } from './recurring-task.js'
import {
  canGovernRepo,
  canGovernTeam,
  canUseRepo,
  clearRepoVisibilityCache,
  isTaskOwnerCandidate,
  manageableRepoIds,
  requireRepoReadActor,
  resolveRepoReadActor,
  teamMemberUserIds,
  teamPermissionDenied,
  visibleRepoIds,
} from './repo-visibility.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { assertHumanOrPrivileged } from './resource-access.js'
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

async function requireUseRepo(ctx: Parameters<RpcHandler>[0], repoId: number) {
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (!(await canUseRepo(db(ctx), actor, repoId)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  return actor
}

async function requireGovernRepo(ctx: Parameters<RpcHandler>[0], repoId: number) {
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (!(await canGovernRepo(db(ctx), actor, repoId)))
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

function repoView(
  row: Record<string, unknown>,
  teamName: string | null,
  credentialIds: number[],
  flags: { canManage: boolean; canGovern: boolean },
) {
  return {
    ...repoRow(row, credentialIds),
    teamName,
    canManage: flags.canManage,
    canGovern: flags.canGovern,
    initSource: row.initSh === null ? 'repo_file' : 'database',
    workdirCacheSource: row.workdirCacheJson === null ? 'repo_file' : 'database',
  }
}

const repoCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      teamId: IdSchema.optional(),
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
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  // 兼容旧调用：省略 teamId 时落到 actor 自己最早创建的团队；显式传 teamId 仍是正常路径。
  const teamId =
    p.teamId ??
    (await (async () => {
      const [owned] = await orm
        .select({ id: teams.id })
        .from(teams)
        .where(
          and(
            eq(teams.ownerUserId, actor.userId),
            eq(teams.isSystem, false),
            isNull(teams.deletedAt),
          ),
        )
        .orderBy(asc(teams.id))
        .limit(1)
      if (!owned)
        throw new RpcError('InvalidParams', '请先创建团队，再创建代码库', { field: 'teamId' })
      return Number(owned.id)
    })())
  if (!(await canGovernTeam(orm, actor, teamId))) teamPermissionDenied()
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
  const auditActor = await requireAuditActor(ctx)
  const time = now()
  try {
    const created = await orm.transaction(async (tx) => {
      const [row] = await tx
        .insert(repos)
        .values({
          teamId,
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
        after: { name: row.name, repoType: row.repoType, teamId: row.teamId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return row
    })
    clearRepoVisibilityCache()
    const teamName = await teamNameOf(orm, teamId)
    return repoView(created, teamName, [], { canManage: true, canGovern: true })
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const repoList: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ teamId: IdSchema.optional() }), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  const visible = [...(await visibleRepoIds(orm, actor))]
  if (visible.length === 0) return { items: [] }
  const rows = await orm
    .select({ repo: repos, teamName: teams.name, teamOwner: teams.ownerUserId })
    .from(repos)
    .innerJoin(teams, eq(teams.id, repos.teamId))
    .where(
      and(
        ne(repos.repoType, 'systemTest'),
        isNull(repos.deletedAt),
        inArray(repos.id, visible),
        eq(teams.isSystem, false),
        p.teamId === undefined ? sql`true` : eq(repos.teamId, p.teamId),
      ),
    )
    .orderBy(sql`${repos.pinnedAt} DESC NULLS LAST`, asc(sql`lower(${repos.name})`), asc(repos.id))
  const repoIds = rows.map((row) => Number(row.repo.id))
  const credentialIdsByRepo = await repoCredentialIdsMap(orm, repoIds)
  const managing = actor.isSuperAdmin ? null : await manageableRepoIds(orm, actor)
  return {
    items: rows.map((row) => {
      const id = Number(row.repo.id)
      const canGovern = actor.isSuperAdmin || Number(row.teamOwner) === actor.userId
      return repoView(
        row.repo as unknown as Record<string, unknown>,
        row.teamName === null ? null : String(row.teamName),
        credentialIdsByRepo.get(id) ?? [],
        {
          canManage: actor.isSuperAdmin || (managing?.has(id) ?? false),
          canGovern,
        },
      )
    }),
  }
}

const repoGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const orm = db(ctx)
  const actor = await requireRepoReadActor(ctx)
  const row = await getRow(orm, 'repos', p.id)
  if (!row || row.repoType === 'systemTest' || row.deletedAt !== null) objectNotFound('repo', p.id)
  const [team] = await orm
    .select({ name: teams.name, ownerUserId: teams.ownerUserId })
    .from(teams)
    .where(eq(teams.id, Number(row.teamId)))
    .limit(1)
  const credentialIds = await repoCredentialIdsMap(orm, [p.id])
  return repoView(
    row,
    team?.name === undefined ? null : String(team.name),
    credentialIds.get(p.id) ?? [],
    {
      canManage: actor.isSuperAdmin || (await manageableRepoIds(orm, actor)).has(p.id),
      canGovern: actor.isSuperAdmin || (team ? Number(team.ownerUserId) === actor.userId : false),
    },
  )
}

const repoSetPinned: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, pinned: z.boolean() }), raw)
  const actor = await requireRepoReadActor(ctx)
  if (!ctx.humanPrincipal) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  const orm = db(ctx)
  await assertRepo(orm, p.id)
  if (!(await canUseRepo(orm, actor, p.id)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  const at = now()
  const [row] = await orm
    .update(repos)
    .set({ pinnedAt: p.pinned ? at : null, updatedAt: at })
    .where(eq(repos.id, p.id))
    .returning({ pinnedAt: repos.pinnedAt })
  return { id: p.id, pinnedAt: row?.pinnedAt == null ? null : Number(row.pinnedAt) }
}

const repoUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      name: NameSchema.optional(),
      teamId: IdSchema.optional(),
      repoType: z.enum(['git', 'local_path', 'empty']).optional(),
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
  const current = await getRow(orm, 'repos', p.id)
  if (!current || current.deletedAt !== null) objectNotFound('repo', p.id)
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  // B4：代码库写权限 = 团队 owner/超管；成员只读（凭证/记忆另走 canManage）。
  if (!(await canGovernRepo(orm, actor, p.id)))
    throw new RpcError('PermissionDenied', '你没有管理该代码库的权限')
  if (p.repoType !== undefined && p.repoType !== current.repoType)
    throw new RpcError('ImmutableField', '代码库类型不能修改')
  const currentTeamId = Number(current.teamId)
  const nextTeamId = p.teamId ?? currentTeamId
  const changesTeam = p.teamId !== undefined && p.teamId !== currentTeamId
  let oldTeamMembers = new Set<number>()
  if (changesTeam) {
    await assertHumanOrPrivileged(ctx)
    if (!(await canGovernTeam(orm, actor, nextTeamId))) teamPermissionDenied()
    const [target] = await orm
      .select({ id: teams.id, isSystem: teams.isSystem })
      .from(teams)
      .where(and(eq(teams.id, nextTeamId), isNull(teams.deletedAt)))
      .limit(1)
    if (!target || target.isSystem) teamPermissionDenied()
    oldTeamMembers = await teamMemberUserIds(orm, currentTeamId)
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
  let movedTaskCount = 0
  let activeSessionCount = 0
  let detachedAgentCount = 0
  let targetTeamName: string | null = null
  const updated = await orm.transaction(async (tx) => {
    const [lockedRepo] = await tx.select().from(repos).where(eq(repos.id, p.id)).for('update')
    if (!lockedRepo || lockedRepo.deletedAt !== null) objectNotFound('repo', p.id)
    if (changesTeam) {
      const openTasks = await tx
        .select({ id: tasks.id, title: tasks.title, ownerUserId: tasks.ownerUserId })
        .from(tasks)
        .where(and(eq(tasks.repoId, p.id), eq(tasks.status, 'open')))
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
          .where(inArray(agents.id, [...assignedAgentIds]))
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
      movedTaskCount = openTasks.length
      await enqueueRepoSearchRefresh(tx, p.id, now())
      targetTeamName = await teamNameOf(orm, nextTeamId)
    }
    const [row] = await tx
      .update(repos)
      .set({
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(changesTeam ? { teamId: nextTeamId } : {}),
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
    return row
  })
  clearRepoVisibilityCache()
  if (changesTeam) ctx.deps.accessChanges.publish([...oldTeamMembers])
  const [team] = await orm
    .select({ name: teams.name, ownerUserId: teams.ownerUserId })
    .from(teams)
    .where(eq(teams.id, Number(updated.teamId)))
    .limit(1)
  const credentialIds = await repoCredentialIdsMap(orm, [p.id])
  return {
    ...repoView(
      updated,
      team?.name === undefined ? targetTeamName : String(team.name),
      credentialIds.get(p.id) ?? [],
      {
        canManage: actor.isSuperAdmin || (await manageableRepoIds(orm, actor)).has(p.id),
        canGovern: actor.isSuperAdmin || (team ? Number(team.ownerUserId) === actor.userId : false),
      },
    ),
    movedTaskCount,
    activeSessionCount,
    detachedAgentCount,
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
  let result: { taskIds: number[]; affectedInTx: number[] }
  try {
    result = await ctx.deps.committedChanges.transaction(ctx.deps.db.orm, async (tx, changes) => {
      const [repo] = await tx.select().from(repos).where(eq(repos.id, p.id)).for('update')
      if (!repo || repo.repoType === 'systemTest' || repo.deletedAt !== null)
        objectNotFound('repo', p.id)
      const affectedInTx = [...(await teamMemberUserIds(tx, Number(repo.teamId)))]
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
        before: { name: repo.name, teamId: repo.teamId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      await tx.delete(credentialRepos).where(eq(credentialRepos.repoId, p.id))
      return { taskIds: openTasks.map((task) => task.id), affectedInTx }
    })
  } catch (error) {
    throw mapPostgresError(error)
  }
  clearRepoVisibilityCache()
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
    'repo/removeCredentialShare': repoRemoveCredentialShare,
    'repo/setCredentialAutoMaterialize': repoSetCredentialAutoMaterialize,
    'repo/setPinned': repoSetPinned,
  }))
    register(method, handler)
}