import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { parse, type Register, stamp } from './business-shared.js'
import { deriveComputerReachability } from './computer-reachability.js'
import { DaemonClientError } from './daemon-client.js'
import { daemonRpcError } from './daemon-error-mapping.js'
import { computers, pullRequests, repos, sessions, taskEvents, tasks, users } from './db/schema.js'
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
import { canUseRepo } from './repo-visibility.js'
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
  repoId: number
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
    .innerJoin(repos, eq(repos.id, tasks.repoId))
    .where(eq(tasks.id, taskId))
  if (!row)
    throw new RpcError('ObjectNotFound', 'task not found', {
      objectType: 'task',
      objectId: String(taskId),
    })
  if (row.repoDeletedAt !== null) throw new RpcError('RepoDeleted', 'Repository is deleted')
  return { task: row.task, repoId: row.repoId, repoGitUrl: row.repoGitUrl }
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
      computerToken: computers.computerToken,
      deletedAt: computers.deletedAt,
    })
    .from(sessions)
    .innerJoin(computers, eq(computers.id, sessions.computerId))
    .where(eq(sessions.id, ctx.agentPrincipal.sessionId))
  if (row?.desiredState !== 'active')
    throw new RpcError('SessionNotFound', 'Session not found', {
      sessionId: ctx.agentPrincipal.sessionId,
    })
  if (row.deletedAt !== null) throw new RpcError('ComputerDeleted', 'Computer is deleted')
  if (!row.computerToken) throw new RpcError('ComputerOffline', 'Computer is offline')
  if (row.taskId !== current.task.id) {
    const author = await resolveRequestAuthor(ctx)
    const [authorTask] = await ctx.deps.db.orm
      .select()
      .from(tasks)
      .where(eq(tasks.id, ctx.agentPrincipal.taskId))
      .limit(1)
    if (!isParentExecutorOf(author, authorTask, current.task))
      throw new RpcError('SessionNotFound', 'Session not found', {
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

function isOnline(lastSeenAt: number | null): boolean {
  return deriveComputerReachability(lastSeenAt) === 'online'
}

function isEnrolled(row: { computerToken: string | null }): row is { computerToken: string } {
  return Boolean(row.computerToken)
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
  if (!userId) throw new RpcError('AuthenticationRequired', 'Human authentication is required')

  if (explicitComputerId !== undefined) {
    const [computer] = await ctx.deps.db.orm
      .select()
      .from(computers)
      .where(eq(computers.id, explicitComputerId))
      .limit(1)
    if (!computer)
      throw new RpcError('PullRequestComputerUnavailable', 'Computer is unavailable', {
        reason: 'deleted',
      })
    if (computer.ownerUserId !== userId)
      throw new RpcError('PullRequestComputerUnavailable', 'Computer is unavailable', {
        reason: 'not_owned',
      })
    if (computer.deletedAt !== null)
      throw new RpcError('PullRequestComputerUnavailable', 'Computer is unavailable', {
        reason: 'deleted',
      })
    if (!isEnrolled(computer))
      throw new RpcError('PullRequestComputerUnavailable', 'Computer is unavailable', {
        reason: 'not_enrolled',
      })
    if (!isOnline(computer.lastSeenAt))
      throw new RpcError('PullRequestComputerUnavailable', 'Computer is unavailable', {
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
        computerToken: computers.computerToken,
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
      isOnline(session.lastSeenAt)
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
  const online = owned.filter((computer) => isEnrolled(computer) && isOnline(computer.lastSeenAt))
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
    throw new RpcError('PullRequestComputerRequired', 'Select a Computer for this operation', {
      reason: 'multiple_online',
    })
  throw new RpcError('PullRequestComputerUnavailable', 'No available Computer', {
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
      throw new RpcError('InvalidParams', 'Agent requests cannot select a Computer')
    const target = await callerTarget(ctx, current)
    if (!target) throw new RpcError('AuthenticationRequired', 'Agent authentication is required')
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
        new RpcError('OutcomeUnknown', 'Pull request operation outcome is unknown'),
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
  const member = await canUseRepo(ctx.deps.db.orm, actor, Number(task.repoId))
  if (author.type !== 'agent') {
    if (!member) throw new RpcError('PermissionDenied', '你没有权限合并该 PR')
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
    throw new RpcError('PermissionDenied', '你没有权限合并该 PR')
}

async function mayMerge(ctx: Parameters<RpcHandler>[0], baseLabel: string, actor: ResourceActor) {
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'agent') return
  const [authorTask] =
    author.taskId === null
      ? []
      : await ctx.deps.db.orm.select().from(tasks).where(eq(tasks.id, author.taskId)).limit(1)
  const privileged =
    actor.isSuperAdmin ||
    (authorTask?.status === 'open' &&
      authorTask.privilegedMode &&
      authorTask.executorAgentId === author.id &&
      authorTask.agentIds.includes(author.id))
  // 非主干放开（成员/父委派已在上一步校验）；主干需特权或超管。
  if (isMain(baseLabel) && !privileged)
    throw new RpcError(
      'PermissionDenied',
      `Target branch ${baseLabel} requires privileged executor`,
    )
}

function requirePullRequestUrl(raw: string): Ref {
  const ref = resolvePullRequestUrl(raw)
  if (!ref) throw new RpcError('InvalidParams', 'Unsupported pull request URL')
  return ref
}

/** Host always comes from the task repository; --repo only overrides its path. */
function listTarget(
  override: string | undefined,
  gitUrl: string | null,
): { host: string; path: string } {
  const identity = gitUrl ? repoIdentity(gitUrl) : null
  if (!identity) throw new RpcError('InvalidParams', '该代码库不是 Git 仓库，无法查询 PR')
  if (override === undefined) return { host: identity.host, path: identity.path }
  const path = override.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  if (!/^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/.test(path))
    throw new RpcError('InvalidParams', '--repo 必须是 owner/repo 形式')
  return { host: identity.host, path }
}

const view: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({
        taskId: z.number().int().positive(),
        url: z.url(),
        computerId: z.number().int().positive().optional(),
      })
      .strict(),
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
    z
      .object({
        title: z.string().trim().min(1).max(2_000),
        body: z.string().max(200_000).optional(),
        base: z.string().trim().min(1).max(300).optional(),
        head: z.string().trim().min(1).max(300).optional(),
        draft: z.boolean(),
      })
      .strict(),
    raw,
  )
  if (!ctx.agentPrincipal)
    throw new RpcError('AuthenticationRequired', 'Agent authentication is required')
  const current = await operationTarget(ctx, ctx.agentPrincipal.taskId)
  const created = await daemonCall(
    ctx,
    current,
    'pullRequest/create',
    {
      ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
      title: p.title,
      ...(p.body === undefined ? {} : { body: p.body }),
      ...(p.base === undefined ? {} : { base: p.base }),
      ...(p.head === undefined ? {} : { head: p.head }),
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
    z
      .object({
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
      })
      .strict(),
    raw,
  )
  if (!ctx.agentPrincipal)
    throw new RpcError('AuthenticationRequired', 'Agent authentication is required')
  const current = await operationTarget(ctx, ctx.agentPrincipal.taskId)
  if (current.sessionId === undefined)
    throw new RpcError('AuthenticationRequired', 'Agent authentication is required')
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
      throw new RpcError('InvalidDaemonResponse', 'Daemon returned an invalid pull request URL', {
        canonicalUrl: item.canonicalUrl,
      })
    return { ...item, canonicalUrl: ref.canonicalUrl }
  })
  return { items, hasMore: result.hasMore, executionComputer: current.executionComputer }
}

const resolveLinks: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ content: z.string().max(2 * 1024 * 1024) }).strict(), raw)
  const [row] = await enrichPullRequestLinks(ctx.deps.db.orm, [{ content: p.content }])
  return { items: row?.pullRequestLinks ?? [] }
}

const merge: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z
      .object({
        taskId: z.number().int().positive(),
        url: z.url(),
        computerId: z.number().int().positive().optional(),
      })
      .strict(),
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
  await mayMerge(ctx, status.base.label, actor)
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
      new RpcError('PullRequestMergeFailed', 'Pull request merge command failed', {
        cliSucceeded: false,
        cliFailureReason: executed.cliFailureReason,
        diagnostic: executed.diagnostic,
      }),
      current.executionComputer,
    )
  if (executed.snapshot.state !== 'merged')
    throw withExecutionComputer(
      new RpcError('OutcomeUnknown', 'Merge was not confirmed by a fresh platform view', {
        cliSucceeded: executed.cliSucceeded,
        cliFailureReason: executed.cliFailureReason,
        diagnostic: executed.diagnostic,
      }),
      current.executionComputer,
    )

  const content = `PR/MR 合并成功：[#${ref.number}](${ref.canonicalUrl})`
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
  return reason === 'not_installed' || reason === 'unauthenticated' || reason === 'rejected'
}

const listComputers: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ taskId: z.number().int().positive() }).strict(), raw)
  await taskContext(ctx, p.taskId)
  const userId = ctx.humanPrincipal?.userId
  if (!userId) throw new RpcError('AuthenticationRequired', 'Human authentication is required')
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
      reachability: deriveComputerReachability(row.lastSeenAt),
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
  register('pullRequest/listComputers', listComputers)
}
