import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { objectNotFound, parse, type Register, stamp } from './business-shared.js'
import { deriveComputerReachability } from './computer-reachability.js'
import { DaemonClientError } from './daemon-client.js'
import { daemonRpcError } from './daemon-error-mapping.js'
import {
  computers,
  pullRequests,
  repos,
  sessions,
  taskEvents,
  tasks,
  teams,
  users,
} from './db/schema.js'
import { isPrivilegedExecutorTask } from './privileged-executor.js'
import {
  createdPullRequest,
  mergeResult,
  pullRequestList,
  pullRequestSnapshot,
  pullRequestStatus,
  type Ref,
  repoIdentity,
  resolvePullRequestUrl,
} from './pull-request-contract.js'
import { enrichPullRequestLinks } from './pull-request-links.js'
import { canReadTeam } from './repo-visibility.js'
import { isParentExecutorOf, resolveRequestAuthor } from './request-author-context.js'
import { type ResourceActor, requireResourceActor } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { recordTaskEvent } from './task-events.js'

type ExecutionComputer = {
  computerId: number
  name: string
  mode: 'session' | 'global'
  source:
    | 'caller_session'
    | 'executor_session'
    | 'recent_selection'
    | 'only_online'
    | 'explicit_selection'
}

type OperationTarget = {
  task: typeof tasks.$inferSelect
  repoId: number | null
  repoGitUrl: string | null
  computerId: number
  sessionId?: number
  executionComputer: ExecutionComputer
}

async function taskContext(ctx: Parameters<RpcHandler>[0], taskId: number) {
  const [row] = await ctx.deps.db.orm
    .select({
      task: tasks,
      repoId: repos.id,
      repoGitUrl: repos.gitUrl,
      repoDeletedAt: repos.deletedAt,
    })
    .from(tasks)
    .leftJoin(repos, eq(repos.id, tasks.repoId))
    .where(eq(tasks.id, taskId))
  if (!row)
    throw new RpcError('ObjectNotFound', '任务不存在', {
      objectType: 'task',
      objectId: String(taskId),
    })
  if (row.repoDeletedAt !== null) throw new RpcError('RepoDeleted', '代码库已删除')
  return {
    task: row.task,
    repoId: Number(row.repoId),
    repoGitUrl: row.repoGitUrl,
  }
}

async function callerTarget(
  ctx: Parameters<RpcHandler>[0],
  current: Awaited<ReturnType<typeof taskContext>>,
): Promise<OperationTarget | undefined> {
  if (!ctx.agentPrincipal) return undefined
  const [row] = await ctx.deps.db.orm
    .select({
      taskId: sessions.taskId,
      desiredState: sessions.desiredState,
      computerId: computers.id,
      computerName: computers.name,
      tokenHash: computers.tokenHash,
      deletedAt: computers.deletedAt,
    })
    .from(sessions)
    .innerJoin(computers, eq(computers.id, sessions.computerId))
    .where(eq(sessions.id, ctx.agentPrincipal.sessionId))
  if (row?.desiredState !== 'active')
    throw new RpcError('SessionNotFound', '对话不存在', {
      sessionId: ctx.agentPrincipal.sessionId,
    })
  if (row.deletedAt !== null) throw new RpcError('ComputerDeleted', '电脑已删除')
  if (!row.tokenHash) throw new RpcError('ComputerOffline', '电脑离线')
  if (row.taskId !== current.task.id) {
    const author = await resolveRequestAuthor(ctx)
    const [authorTask] = await ctx.deps.db.orm
      .select()
      .from(tasks)
      .where(eq(tasks.id, ctx.agentPrincipal.taskId))
      .limit(1)
    if (!isParentExecutorOf(author, authorTask, current.task))
      throw new RpcError('SessionNotFound', '对话不存在', {
        sessionId: ctx.agentPrincipal.sessionId,
      })
  }
  return {
    task: current.task,
    repoId: current.repoId,
    repoGitUrl: current.repoGitUrl,
    computerId: row.computerId,
    sessionId: ctx.agentPrincipal.sessionId,
    executionComputer: {
      computerId: row.computerId,
      name: row.computerName,
      mode: 'session',
      source: 'caller_session',
    },
  }
}

function isOnline(lastSeenAt: number | null, tunnelReachable: boolean): boolean {
  return deriveComputerReachability(lastSeenAt, tunnelReachable) === 'online'
}

function isEnrolled(row: { tokenHash: Buffer | null }): row is { tokenHash: Buffer } {
  return row.tokenHash !== null
}

async function savePreference(ctx: Parameters<RpcHandler>[0], userId: number, computerId: number) {
  await ctx.deps.db.orm
    .update(users)
    .set({ lastPullRequestComputerId: computerId, updatedAt: stamp() })
    .where(eq(users.id, userId))
}

async function readPreference(
  ctx: Parameters<RpcHandler>[0],
  userId: number,
): Promise<number | null> {
  const [row] = await ctx.deps.db.orm
    .select({ computerId: users.lastPullRequestComputerId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return row?.computerId ?? null
}

async function humanTarget(
  ctx: Parameters<RpcHandler>[0],
  current: Awaited<ReturnType<typeof taskContext>>,
  explicitComputerId?: number,
): Promise<OperationTarget> {
  const userId = ctx.humanPrincipal?.userId
  if (!userId) throw new RpcError('AuthenticationRequired', '需要用户账号登录')

  if (explicitComputerId !== undefined) {
    const [computer] = await ctx.deps.db.orm
      .select()
      .from(computers)
      .where(eq(computers.id, explicitComputerId))
      .limit(1)
    if (!computer)
      throw new RpcError('PullRequestComputerUnavailable', '电脑不可用', {
        reason: 'deleted',
      })
    if (computer.ownerUserId !== userId)
      throw new RpcError('PullRequestComputerUnavailable', '电脑不可用', {
        reason: 'not_owned',
      })
    if (computer.deletedAt !== null)
      throw new RpcError('PullRequestComputerUnavailable', '电脑不可用', {
        reason: 'deleted',
      })
    if (!isEnrolled(computer))
      throw new RpcError('PullRequestComputerUnavailable', '电脑不可用', {
        reason: 'not_enrolled',
      })
    if (!isOnline(computer.lastSeenAt, ctx.deps.daemonTransport.isReachable(computer.id)))
      throw new RpcError('PullRequestComputerUnavailable', '电脑不可用', {
        reason: 'offline',
      })
    await savePreference(ctx, userId, computer.id)
    return {
      task: current.task,
      repoId: current.repoId,
      repoGitUrl: current.repoGitUrl,
      computerId: computer.id,
      executionComputer: {
        computerId: computer.id,
        name: computer.name,
        mode: 'global',
        source: 'explicit_selection',
      },
    }
  }

  if (current.task.executorAgentId !== null) {
    const executorSessions = await ctx.deps.db.orm
      .select({
        sessionId: sessions.id,
        computerId: computers.id,
        computerName: computers.name,
        ownerUserId: computers.ownerUserId,
        tokenHash: computers.tokenHash,
        lastSeenAt: computers.lastSeenAt,
        deletedAt: computers.deletedAt,
      })
      .from(sessions)
      .innerJoin(computers, eq(computers.id, sessions.computerId))
      .where(
        and(
          eq(sessions.taskId, current.task.id),
          eq(sessions.agentId, current.task.executorAgentId),
          eq(sessions.desiredState, 'active'),
        ),
      )
      .limit(2)
    const session = executorSessions.length === 1 ? executorSessions[0] : undefined
    if (
      session &&
      session.ownerUserId === userId &&
      session.deletedAt === null &&
      isEnrolled(session) &&
      isOnline(session.lastSeenAt, ctx.deps.daemonTransport.isReachable(session.computerId))
    )
      return {
        task: current.task,
        repoId: current.repoId,
        repoGitUrl: current.repoGitUrl,
        computerId: session.computerId,
        sessionId: session.sessionId,
        executionComputer: {
          computerId: session.computerId,
          name: session.computerName,
          mode: 'session',
          source: 'executor_session',
        },
      }
  }

  const preferenceComputerId = await readPreference(ctx, userId)
  const owned = await ctx.deps.db.orm
    .select()
    .from(computers)
    .where(and(eq(computers.ownerUserId, userId), isNull(computers.deletedAt)))
    .orderBy(asc(computers.id))
  const online = owned.filter(
    (computer) =>
      isEnrolled(computer) &&
      isOnline(computer.lastSeenAt, ctx.deps.daemonTransport.isReachable(computer.id)),
  )
  const recent = online.find((computer) => computer.id === preferenceComputerId)
  const selected = recent ?? (online.length === 1 ? online[0] : undefined)
  if (selected && isEnrolled(selected))
    return {
      task: current.task,
      repoId: current.repoId,
      repoGitUrl: current.repoGitUrl,
      computerId: selected.id,
      executionComputer: {
        computerId: selected.id,
        name: selected.name,
        mode: 'global',
        source: recent ? 'recent_selection' : 'only_online',
      },
    }
  if (online.length > 1)
    throw new RpcError('PullRequestComputerRequired', '请为本次操作选择电脑', {
      reason: 'multiple_online',
    })
  throw new RpcError('PullRequestComputerUnavailable', '没有可用的电脑', {
    reason: owned.length === 0 ? 'no_computer' : 'all_offline',
  })
}

async function operationTarget(
  ctx: Parameters<RpcHandler>[0],
  taskId: number,
  explicitComputerId?: number,
) {
  const current = await taskContext(ctx, taskId)
  if (ctx.agentPrincipal) {
    if (explicitComputerId !== undefined)
      throw new RpcError('InvalidParams', '智能体请求不能选择电脑')
    const target = await callerTarget(ctx, current)
    if (!target) throw new RpcError('AuthenticationRequired', '需要智能体身份')
    return target
  }
  return humanTarget(ctx, current, explicitComputerId)
}

async function daemonCall<T>(
  ctx: Parameters<RpcHandler>[0],
  target: OperationTarget,
  action: string,
  body: unknown,
  schema: z.ZodType<T>,
): Promise<T> {
  try {
    return await ctx.deps.daemonClient.transient(
      target.computerId,
      action,
      body,
      schema,
      ctx.requestId,
    )
  } catch (error) {
    if (error instanceof DaemonClientError) {
      const rpcError = daemonRpcError(error)
      if (rpcError) throw withExecutionComputer(rpcError, target.executionComputer)
      if (error.code === 'ComputerOffline')
        throw withExecutionComputer(
          new RpcError('ComputerOffline', error.message),
          target.executionComputer,
        )
      if (error.code === 'InvalidDaemonResponse')
        throw withExecutionComputer(
          new RpcError('InvalidDaemonResponse', error.message),
          target.executionComputer,
        )
      throw withExecutionComputer(
        new RpcError('OutcomeUnknown', '变更操作结果未知'),
        target.executionComputer,
      )
    }
    throw error
  }
}

function withExecutionComputer(error: RpcError, executionComputer: ExecutionComputer): RpcError {
  const data =
    error.data === undefined
      ? { executionComputer }
      : typeof error.data === 'object' && error.data !== null && !Array.isArray(error.data)
        ? { ...error.data, executionComputer }
        : error.data
  return new RpcError(error.code, error.message, data, error.httpStatus)
}

function snapshotDto(snapshot: z.infer<typeof pullRequestSnapshot>, lastRefreshedAt: number) {
  return {
    title: snapshot.title,
    body: snapshot.body,
    state: snapshot.state,
    author: snapshot.author,
    isDraft: snapshot.isDraft,
    head: { label: snapshot.head.label, sha: snapshot.head.sha },
    base: { label: snapshot.base.label },
    updatedAt: snapshot.updatedAt,
    mergeable: snapshot.mergeable,
    mergeState: snapshot.mergeState,
    mergeConditions: snapshot.mergeConditions.map((condition) => ({
      level: condition.level,
      text: condition.text,
      ...(condition.url === undefined ? {} : { url: condition.url }),
      ...(condition.action === undefined ? {} : { action: condition.action }),
    })),
    changeSummary:
      snapshot.changeSummary.status === 'available'
        ? {
            status: 'available' as const,
            commitCount: snapshot.changeSummary.commitCount,
            changedFileCount: snapshot.changeSummary.changedFileCount,
            deletedFileCount: snapshot.changeSummary.deletedFileCount,
            addedLineCount: snapshot.changeSummary.addedLineCount,
            deletedLineCount: snapshot.changeSummary.deletedLineCount,
            lowerBoundFields: [...snapshot.changeSummary.lowerBoundFields],
          }
        : {
            status: 'unavailable' as const,
            reason: snapshot.changeSummary.reason,
          },
    lastRefreshedAt,
  }
}

async function upsert(
  ctx: Parameters<RpcHandler>[0],
  ref: Ref,
  snapshot: z.infer<typeof pullRequestSnapshot>,
) {
  const at = stamp()
  await ctx.deps.db.orm
    .insert(pullRequests)
    .values({
      canonicalUrl: ref.canonicalUrl,
      platform: ref.platform,
      host: ref.host,
      repositoryPath: ref.repositoryPath,
      number: ref.number,
      title: snapshot.title,
      state: snapshot.state,
      author: snapshot.author,
      isDraft: snapshot.isDraft,
      headLabel: snapshot.head.label,
      baseLabel: snapshot.base.label,
      mergeState: snapshot.mergeState,
      platformUpdatedAt: snapshot.updatedAt,
      createdAt: at,
      lastRefreshedAt: at,
    })
    .onConflictDoUpdate({
      target: pullRequests.canonicalUrl,
      set: {
        title: snapshot.title,
        state: snapshot.state,
        author: snapshot.author,
        isDraft: snapshot.isDraft,
        headLabel: snapshot.head.label,
        baseLabel: snapshot.base.label,
        mergeState: snapshot.mergeState,
        platformUpdatedAt: snapshot.updatedAt,
        lastRefreshedAt: at,
      },
    })
  return snapshotDto(snapshot, at)
}

function isMain(label: string) {
  const branch = label.replace(/^\+/, '').replace(/^refs\/heads\//, '')
  return (
    ['main', 'master', 'develop', 'development', 'dev'].includes(branch) ||
    branch.startsWith('release/')
  )
}

/** PR 合并访问：任务库成员 ∪ 父 executor（直属子任务，含跨库）∪ 超管；非成员/非父 -> 403。 */
async function assertTaskMergeAccess(
  ctx: Parameters<RpcHandler>[0],
  task: typeof tasks.$inferSelect,
  actor: ResourceActor,
): Promise<void> {
  const author = await resolveRequestAuthor(ctx)
  const member = await canReadTeam(ctx.deps.db.orm, actor, Number(task.teamId))
  if (author.type !== 'agent') {
    if (!member) throw new RpcError('PermissionDenied', '你没有权限合并该变更')
    return
  }
  let authorTask: typeof tasks.$inferSelect | undefined
  if (author.taskId !== null) {
    const [row] = await ctx.deps.db.orm
      .select()
      .from(tasks)
      .where(eq(tasks.id, author.taskId))
      .limit(1)
    authorTask = row
  }
  if (!member && !isParentExecutorOf(author, authorTask, task))
    throw new RpcError('PermissionDenied', '你没有权限合并该变更')
}

const DONE_PATCH_MAX_FILES = 3
/** 新增行、删除行各自的上限；两侧分开计算，一方的规模不会被另一方抵消。 */
const DONE_PATCH_MAX_LINES = 30
const DONE_PATCH_COUNTED_FIELDS = new Set([
  'changedFileCount',
  'deletedFileCount',
  'addedLineCount',
  'deletedLineCount',
])

/**
 * done 阶段低风险小修复的唯一判定。
 * 语义范围（测试 / lint / 注释 / 文档笔误 / 失效命令 / 坏链接）由复盘提示词约束；
 * 这里只校验程序能验证的硬条件，任一不满足即回到负责人合并。
 */
async function canMergeDonePatch(
  ctx: Parameters<RpcHandler>[0],
  target: OperationTarget,
  ref: Ref,
  author: Awaited<ReturnType<typeof resolveRequestAuthor>>,
): Promise<boolean> {
  const task = target.task
  if (task.status !== 'open' || task.workflowStage !== 'done') return false
  if (author.type !== 'agent') return false
  if (author.taskId !== task.id || task.reviewerAgentId !== author.id) return false
  const repo = target.repoGitUrl === null ? null : repoIdentity(target.repoGitUrl)
  if (!repo || repo.host !== ref.host || repo.path !== ref.repositoryPath) return false

  const snapshot = await daemonCall(
    ctx,
    target,
    'pullRequest/view',
    {
      ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
      ref,
    },
    pullRequestSnapshot,
  )
  if (!snapshot.mergeable) return false
  const summary = snapshot.changeSummary
  if (summary.status !== 'available') return false
  if (summary.lowerBoundFields.some((field) => DONE_PATCH_COUNTED_FIELDS.has(field))) return false
  return (
    summary.changedFileCount <= DONE_PATCH_MAX_FILES &&
    summary.deletedFileCount === 0 &&
    summary.addedLineCount <= DONE_PATCH_MAX_LINES &&
    summary.deletedLineCount <= DONE_PATCH_MAX_LINES
  )
}

async function mayMerge(
  ctx: Parameters<RpcHandler>[0],
  target: OperationTarget,
  ref: Ref,
  status: z.infer<typeof pullRequestStatus>,
) {
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'agent') return
  const [authorTask] =
    author.taskId === null
      ? []
      : await ctx.deps.db.orm.select().from(tasks).where(eq(tasks.id, author.taskId)).limit(1)
  // 非主干放开（成员/父委派已在上一步校验）；主干需特权执行者，或 done 阶段低风险修复。
  const privileged = authorTask !== undefined && isPrivilegedExecutorTask(authorTask, author.id)
  if (!isMain(status.base.label) || privileged) return
  if (status.state === 'open' && (await canMergeDonePatch(ctx, target, ref, author))) return
  const done = target.task.status === 'open' && target.task.workflowStage === 'done'
  throw new RpcError(
    'PermissionDenied',
    done
      ? '主干变更需要负责人合并；仅任务完成阶段的低风险小修复可由本任务 reviewer 合并'
      : `目标分支 ${status.base.label} 需要特权执行者`,
  )
}

function requirePullRequestUrl(raw: string): Ref {
  const ref = resolvePullRequestUrl(raw)
  if (!ref) throw new RpcError('InvalidParams', '不支持的变更链接')
  return ref
}

/** Host always comes from the task repository; --repo only overrides its path. */
function listTarget(
  override: string | undefined,
  gitUrl: string | null,
): { host: string; path: string } {
  const identity = gitUrl ? repoIdentity(gitUrl) : null
  if (!identity) throw new RpcError('InvalidParams', '该代码库不是 Git 仓库，无法查询变更')
  if (override === undefined) return { host: identity.host, path: identity.path }
  const path = override.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  if (!/^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/.test(path))
    throw new RpcError('InvalidParams', '--repo 必须是 owner/repo 形式')
  return { host: identity.host, path }
}

type CreateRepoTarget = {
  host: string
  repositoryPath: string
  head: string
  base: string
}

/**
 * `pr create --repo-id` 的目标解析：代码库记录 -> 平台 host + 仓库路径 + 默认分支。
 * 读权限由 REPO_READ_SCOPE 统一判定；这里只处理可见性与仓库身份，不发平台请求。
 */
async function resolveCreateRepoTarget(
  ctx: Parameters<RpcHandler>[0],
  repoId: number,
  head: string | undefined,
  base: string | undefined,
): Promise<CreateRepoTarget> {
  if (head === undefined)
    throw new RpcError('InvalidParams', '指定 --repo-id 时必须用 --head 指定源分支')
  const [row] = await ctx.deps.db.orm
    .select({ repo: repos, teamDeletedAt: teams.deletedAt, teamIsSystem: teams.isSystem })
    .from(repos)
    .innerJoin(teams, eq(teams.id, repos.teamId))
    .where(eq(repos.id, repoId))
    .limit(1)
  if (!row || row.repo.deletedAt !== null || row.teamDeletedAt !== null || row.teamIsSystem)
    objectNotFound('repo', repoId)
  const repo = row.repo
  if ((repo.repoType !== 'git' && repo.repoType !== 'builtin_gitea') || repo.gitUrl === null)
    throw new RpcError('InvalidParams', '该代码库没有远端 Git 仓库，不能创建变更')
  const identity = repoIdentity(repo.gitUrl)
  if (!identity) throw new RpcError('InvalidParams', '该代码库没有远端 Git 仓库，不能创建变更')
  const targetBase = base ?? repo.branch
  if (targetBase === null || targetBase.trim() === '')
    throw new RpcError('InvalidParams', '请用 --base 指定目标分支')
  return { host: identity.host, repositoryPath: identity.path, head, base: targetBase }
}

const view: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: z.number().int().positive(),
      url: z.url(),
      computerId: z.number().int().positive().optional(),
    }),
    raw,
  )
  const ref = requirePullRequestUrl(p.url)
  const current = await operationTarget(ctx, p.taskId, p.computerId)
  const result = await daemonCall(
    ctx,
    current,
    'pullRequest/view',
    {
      ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
      ref,
    },
    pullRequestSnapshot,
  )
  return { ...(await upsert(ctx, ref, result)), executionComputer: current.executionComputer }
}

const create: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      title: z.string().trim().min(1).max(2_000),
      body: z.string().max(200_000).optional(),
      base: z.string().trim().min(1).max(300).optional(),
      head: z.string().trim().min(1).max(300).optional(),
      draft: z.boolean(),
      repoId: z.number().int().positive().optional(),
    }),
    raw,
  )
  if (!ctx.agentPrincipal) throw new RpcError('AuthenticationRequired', '需要智能体身份')
  const current = await operationTarget(ctx, ctx.agentPrincipal.taskId)
  const target =
    p.repoId === undefined
      ? undefined
      : await resolveCreateRepoTarget(ctx, p.repoId, p.head, p.base)
  const head = target?.head ?? p.head
  const base = target?.base ?? p.base
  const created = await daemonCall(
    ctx,
    current,
    'pullRequest/create',
    {
      ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
      title: p.title,
      ...(p.body === undefined ? {} : { body: p.body }),
      ...(base === undefined ? {} : { base }),
      ...(head === undefined ? {} : { head }),
      ...(target === undefined
        ? {}
        : { target: { host: target.host, repositoryPath: target.repositoryPath } }),
      draft: p.draft,
    },
    createdPullRequest,
  )
  const ref = requirePullRequestUrl(created.canonicalUrl)
  let snapshot: ReturnType<typeof snapshotDto> | null = null
  try {
    const result = await daemonCall(
      ctx,
      current,
      'pullRequest/view',
      {
        ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
        ref,
      },
      pullRequestSnapshot,
    )
    snapshot = await upsert(ctx, ref, result)
  } catch {
    // The PR exists; only its snapshot could not be refreshed. Keep the link.
    snapshot = null
  }
  return { canonicalUrl: ref.canonicalUrl, snapshot }
}

const list: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      repo: z.string().trim().min(1).max(300).optional(),
      state: z.enum(['open', 'closed', 'merged', 'all']).default('open'),
      author: z.string().trim().min(1).max(300).optional(),
      base: z.string().trim().min(1).max(300).optional(),
      labels: z.array(z.string().trim().min(1).max(300)).max(50).optional(),
      createdAfter: z.string().trim().min(1).max(100).optional(),
      createdBefore: z.string().trim().min(1).max(100).optional(),
      updatedAfter: z.string().trim().min(1).max(100).optional(),
      updatedBefore: z.string().trim().min(1).max(100).optional(),
      limit: z.number().int().min(1).max(100).default(30),
    }),
    raw,
  )
  if (!ctx.agentPrincipal) throw new RpcError('AuthenticationRequired', '需要智能体身份')
  const current = await operationTarget(ctx, ctx.agentPrincipal.taskId)
  if (current.sessionId === undefined)
    throw new RpcError('AuthenticationRequired', '需要智能体身份')
  const target = listTarget(p.repo, current.repoGitUrl)
  const result = await daemonCall(
    ctx,
    current,
    'pullRequest/list',
    {
      sessionId: current.sessionId,
      host: target.host,
      repositoryPath: target.path,
      state: p.state,
      ...(p.author === undefined ? {} : { author: p.author }),
      ...(p.base === undefined ? {} : { base: p.base }),
      ...(p.labels === undefined ? {} : { labels: p.labels }),
      ...(p.createdAfter === undefined ? {} : { createdAfter: p.createdAfter }),
      ...(p.createdBefore === undefined ? {} : { createdBefore: p.createdBefore }),
      ...(p.updatedAfter === undefined ? {} : { updatedAfter: p.updatedAfter }),
      ...(p.updatedBefore === undefined ? {} : { updatedBefore: p.updatedBefore }),
      limit: p.limit,
    },
    pullRequestList,
  )
  const items = result.items.map((item) => {
    const ref = resolvePullRequestUrl(item.canonicalUrl)
    if (!ref)
      throw new RpcError('InvalidDaemonResponse', '接入器返回了无效的变更链接', {
        canonicalUrl: item.canonicalUrl,
      })
    return { ...item, canonicalUrl: ref.canonicalUrl }
  })
  return { items, hasMore: result.hasMore, executionComputer: current.executionComputer }
}

const resolveLinks: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ content: z.string().max(2 * 1024 * 1024) }), raw)
  const [row] = await enrichPullRequestLinks(ctx.deps.db.orm, [{ content: p.content }])
  return { items: row?.pullRequestLinks ?? [] }
}

const merge: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: z.number().int().positive(),
      url: z.url(),
      computerId: z.number().int().positive().optional(),
    }),
    raw,
  )
  const ref = requirePullRequestUrl(p.url)
  const actor = await requireResourceActor(ctx)
  const current = await operationTarget(ctx, p.taskId, p.computerId)
  await assertTaskMergeAccess(ctx, current.task, actor)
  const status = await daemonCall(
    ctx,
    current,
    'pullRequest/status',
    {
      ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
      ref,
    },
    pullRequestStatus,
  )
  await mayMerge(ctx, current, ref, status)
  if (status.state === 'merged') {
    const snapshot = await daemonCall(
      ctx,
      current,
      'pullRequest/view',
      {
        ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
        ref,
      },
      pullRequestSnapshot,
    )
    const stored = await upsert(ctx, ref, snapshot)
    return {
      outcome: 'merged',
      cliSucceeded: true,
      cliFailureReason: null,
      diagnostic: null,
      snapshot: stored,
      executionComputer: current.executionComputer,
    }
  }

  const executed = await daemonCall(
    ctx,
    current,
    'pullRequest/merge',
    {
      ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
      ref,
    },
    mergeResult,
  )
  const stored = await upsert(ctx, ref, executed.snapshot)
  if (
    executed.snapshot.state !== 'merged' &&
    !executed.cliSucceeded &&
    isDefiniteMergeFailure(executed.cliFailureReason)
  )
    throw withExecutionComputer(
      new RpcError('PullRequestMergeFailed', '变更合并命令执行失败', {
        cliSucceeded: false,
        cliFailureReason: executed.cliFailureReason,
        diagnostic: executed.diagnostic,
      }),
      current.executionComputer,
    )
  if (executed.snapshot.state !== 'merged')
    throw withExecutionComputer(
      new RpcError('OutcomeUnknown', '未能通过平台最新状态确认合并结果', {
        cliSucceeded: executed.cliSucceeded,
        cliFailureReason: executed.cliFailureReason,
        diagnostic: executed.diagnostic,
      }),
      current.executionComputer,
    )

  const content = `变更已合并：[#${ref.number}](${ref.canonicalUrl})`
  const emitted = await ctx.deps.committedChanges.transaction(
    ctx.deps.db.orm,
    async (tx, changes) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, p.taskId)).for('update')
      const [existing] = await tx
        .select({ id: taskEvents.id })
        .from(taskEvents)
        .where(
          and(
            eq(taskEvents.taskId, p.taskId),
            eq(taskEvents.type, 'pull_request_merged'),
            eq(taskEvents.content, content),
          ),
        )
        .limit(1)
      if (existing) return false
      await recordTaskEvent(tx, { taskId: p.taskId, type: 'pull_request_merged', content }, changes)
      return true
    },
  )
  if (emitted) await ctx.deps.coordinator.wakeTask(p.taskId)
  return {
    outcome: 'merged',
    cliSucceeded: executed.cliSucceeded,
    cliFailureReason: executed.cliFailureReason,
    diagnostic: executed.diagnostic,
    snapshot: stored,
    executionComputer: current.executionComputer,
  }
}

function isDefiniteMergeFailure(reason: z.infer<typeof mergeResult>['cliFailureReason']): boolean {
  return (
    reason === 'not_installed' ||
    reason === 'unauthenticated' ||
    reason === 'not_found' ||
    reason === 'rejected'
  )
}

const close: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      taskId: z.number().int().positive(),
      url: z.url(),
      computerId: z.number().int().positive().optional(),
    }),
    raw,
  )
  const ref = requirePullRequestUrl(p.url)
  const current = await operationTarget(ctx, p.taskId, p.computerId)
  const session = current.sessionId === undefined ? {} : { sessionId: current.sessionId }
  const status = await daemonCall(
    ctx,
    current,
    'pullRequest/status',
    { ...session, ref },
    pullRequestStatus,
  )
  if (status.state === 'closed') {
    const snapshot = await daemonCall(
      ctx,
      current,
      'pullRequest/view',
      { ...session, ref },
      pullRequestSnapshot,
    )
    const stored = await upsert(ctx, ref, snapshot)
    return { ...stored, executionComputer: current.executionComputer }
  }
  const snapshot = await daemonCall(
    ctx,
    current,
    'pullRequest/close',
    { ...session, ref },
    pullRequestSnapshot,
  )
  if (snapshot.state !== 'closed')
    throw withExecutionComputer(
      new RpcError('OutcomeUnknown', '未能通过平台最新状态确认关闭结果'),
      current.executionComputer,
    )
  const stored = await upsert(ctx, ref, snapshot)
  return { ...stored, executionComputer: current.executionComputer }
}

const update: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({
        taskId: z.number().int().positive(),
        url: z.url(),
        computerId: z.number().int().positive().optional(),
        title: z.string().trim().min(1).max(2_000).optional(),
        body: z.string().max(200_000).optional(),
      })
      .refine((value) => value.title !== undefined || value.body !== undefined, {
        message: '至少指定标题或描述',
        path: ['title'],
      }),
    raw,
  )
  const ref = requirePullRequestUrl(p.url)
  const current = await operationTarget(ctx, p.taskId, p.computerId)
  const snapshot = await daemonCall(
    ctx,
    current,
    'pullRequest/update',
    {
      ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
      ref,
      ...(p.title === undefined ? {} : { title: p.title }),
      ...(p.body === undefined ? {} : { body: p.body }),
    },
    pullRequestSnapshot,
  )
  const stored = await upsert(ctx, ref, snapshot)
  return { ...stored, executionComputer: current.executionComputer }
}

const listComputers: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ taskId: z.number().int().positive() }), raw)
  await taskContext(ctx, p.taskId)
  const userId = ctx.humanPrincipal?.userId
  if (!userId) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  const preferenceComputerId = await readPreference(ctx, userId)
  const rows = await ctx.deps.db.orm
    .select()
    .from(computers)
    .where(and(eq(computers.ownerUserId, userId), isNull(computers.deletedAt)))
    .orderBy(asc(computers.id))
  const ids = new Set(rows.map((row) => row.id))
  const recentComputerId =
    preferenceComputerId && ids.has(preferenceComputerId) ? preferenceComputerId : null
  return {
    items: rows.map((row) => ({
      computerId: row.id,
      name: row.name,
      platform: row.platform,
      reachability: deriveComputerReachability(
        row.lastSeenAt,
        ctx.deps.daemonTransport.isReachable(row.id),
      ),
      lastSeenAt: row.lastSeenAt,
      enrolled: isEnrolled(row),
      recent: row.id === recentComputerId,
    })),
    recentComputerId,
  }
}

export function registerPullRequestRoutes(register: Register) {
  register('pullRequest/resolveLinks', resolveLinks)
  register('pullRequest/view', view)
  register('pullRequest/list', list)
  register('pullRequest/create', create)
  register('pullRequest/merge', merge)
  register('pullRequest/close', close)
  register('pullRequest/update', update)
  register('pullRequest/listComputers', listComputers)
}
