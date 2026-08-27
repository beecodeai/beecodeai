import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { parse, type Register, stamp } from './business-shared.js'
import { DaemonClientError } from './daemon-client.js'
import { computers, pullRequests, repos, sessions, taskEvents, tasks } from './db/schema.js'
import { mergeResult, pullRequestSnapshot, type Ref, resolveUrl } from './pull-request-contract.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { recordTaskEvent } from './task-events.js'

const PR_MERGE_DAEMON_TIMEOUT_MS = 25_000

async function target(ctx: Parameters<RpcHandler>[0], taskId: number) {
  const [task] = await ctx.deps.db.orm.select().from(tasks).where(eq(tasks.id, taskId))
  if (!task)
    throw new RpcError('ObjectNotFound', 'task not found', {
      objectType: 'task',
      objectId: String(taskId),
    })
  if (!task.executorAgentId) throw new RpcError('SessionNotFound', 'Task has no executor Session')
  const rows = await ctx.deps.db.orm
    .select({
      id: sessions.id,
      daemonEndpoint: computers.daemonEndpoint,
      deletedAt: computers.deletedAt,
    })
    .from(sessions)
    .innerJoin(computers, eq(computers.id, sessions.computerId))
    .where(
      and(
        eq(sessions.taskId, taskId),
        eq(sessions.agentId, task.executorAgentId),
        eq(sessions.desiredState, 'active'),
      ),
    )
  if (rows.length !== 1)
    throw new RpcError('SessionNotFound', 'Task has no unique executor Session')
  const row = rows[0]
  if (!row) throw new RpcError('SessionNotFound', 'Task has no unique executor Session')
  if (row.deletedAt !== null) throw new RpcError('ComputerDeleted', 'Computer is deleted')
  if (!row.daemonEndpoint) throw new RpcError('ComputerOffline', 'Computer is offline')
  return { task, sessionId: row.id, endpoint: row.daemonEndpoint }
}

async function repoTarget(ctx: Parameters<RpcHandler>[0], taskId: number) {
  const [row] = await ctx.deps.db.orm
    .select({
      task: tasks,
      computerId: repos.computerId,
      daemonEndpoint: computers.daemonEndpoint,
      deletedAt: computers.deletedAt,
    })
    .from(tasks)
    .innerJoin(repos, eq(repos.id, tasks.repoId))
    .leftJoin(computers, eq(computers.id, repos.computerId))
    .where(eq(tasks.id, taskId))
  if (!row) throw new RpcError('ObjectNotFound', 'task not found', { objectType: 'task', objectId: String(taskId) })
  if (row.computerId === null || row.daemonEndpoint === null)
    throw new RpcError('ComputerOffline', 'Repository has no available Computer')
  if (row.deletedAt !== null) throw new RpcError('ComputerDeleted', 'Computer is deleted')
  return { task: row.task, endpoint: row.daemonEndpoint, sessionId: undefined as number | undefined }
}

async function callerTarget(ctx: Parameters<RpcHandler>[0], taskId: number) {
  if (!ctx.sessionContext) return undefined
  let value: unknown
  try { value = JSON.parse(Buffer.from(ctx.sessionContext, 'base64url').toString()) } catch { return undefined }
  const parsed = z.object({ sessionId: z.number().int().positive() }).safeParse(value)
  if (!parsed.success) return undefined
  const [row] = await ctx.deps.db.orm
    .select({ task: tasks, daemonEndpoint: computers.daemonEndpoint, deletedAt: computers.deletedAt })
    .from(sessions)
    .innerJoin(computers, eq(computers.id, sessions.computerId))
    .innerJoin(tasks, eq(tasks.id, taskId))
    .where(eq(sessions.id, parsed.data.sessionId))
  if (!row || row.deletedAt !== null || !row.daemonEndpoint) return undefined
  return { task: row.task, endpoint: row.daemonEndpoint, sessionId: parsed.data.sessionId }
}

async function daemonCall<T>(
  ctx: Parameters<RpcHandler>[0],
  endpoint: string,
  action: string,
  body: unknown,
  schema: z.ZodType<T>,
  timeoutMs?: number,
): Promise<T> {
  try {
    return await ctx.deps.daemonClient.transient(
      endpoint,
      action,
      body,
      schema,
      ctx.requestId,
      undefined,
      timeoutMs,
    )
  } catch (error) {
    if (error instanceof DaemonClientError) {
      if (error.code === 'ComputerOffline') throw new RpcError('ComputerOffline', error.message)
      if (error.code === 'InvalidDaemonResponse' || error.code === 'DaemonRpcError')
        throw new RpcError('InvalidDaemonResponse', error.message)
      throw new RpcError('OutcomeUnknown', 'Pull request operation outcome is unknown')
    }
    throw error
  }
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

async function mayMerge(
  ctx: Parameters<RpcHandler>[0],
  task: typeof tasks.$inferSelect,
  baseLabel: string,
) {
  const author = await resolveRequestAuthor(ctx)
  if (author.type !== 'agent') return
  const [authorTask] = await ctx.deps.db.orm.select().from(tasks).where(eq(tasks.id, author.taskId))
  const privileged =
    authorTask?.status === 'open' &&
    authorTask.privilegedMode &&
    authorTask.executorAgentId === author.id &&
    authorTask.agentIds.includes(author.id)
  const activeExecutor =
    author.taskId === task.id &&
    task.status === 'open' &&
    task.executorAgentId === author.id &&
    task.agentIds.includes(author.id)
  if (!privileged && (!activeExecutor || isMain(baseLabel)))
    throw new RpcError(
      'PermissionDenied',
      `Target branch ${baseLabel} requires privileged executor`,
    )
}

const view: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ taskId: z.number().int().positive(), url: z.url() }).strict(), raw)
  const ref = resolveUrl(p.url)
  const current = (await callerTarget(ctx, p.taskId)) ?? (await repoTarget(ctx, p.taskId).catch(async () => target(ctx, p.taskId)))
  const result = await daemonCall(
    ctx,
    current.endpoint,
    'pullRequest/view',
    { ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }), url: ref.canonicalUrl },
    pullRequestSnapshot,
  )
  return upsert(ctx, ref, result)
}

const merge: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ taskId: z.number().int().positive(), url: z.url() }).strict(), raw)
  const ref = resolveUrl(p.url)
  const firstTarget = (await callerTarget(ctx, p.taskId)) ?? (await repoTarget(ctx, p.taskId).catch(async () => target(ctx, p.taskId)))
  const before = await daemonCall(
    ctx,
    firstTarget.endpoint,
    'pullRequest/view',
    { ...(firstTarget.sessionId === undefined ? {} : { sessionId: firstTarget.sessionId }), url: ref.canonicalUrl },
    pullRequestSnapshot,
  )
  await upsert(ctx, ref, before)
  await mayMerge(ctx, firstTarget.task, before.base.label)
  if (before.state === 'merged')
    return {
      outcome: 'merged',
      cliSucceeded: true,
      cliFailureReason: null,
      diagnostic: null,
      snapshot: snapshotDto(before, stamp()),
    }

  const current = firstTarget
  const executed = await daemonCall(
    ctx,
    current.endpoint,
    'pullRequest/merge',
    { ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }), url: ref.canonicalUrl },
    mergeResult,
    PR_MERGE_DAEMON_TIMEOUT_MS,
  )
  const after = await daemonCall(
    ctx,
    current.endpoint,
    'pullRequest/view',
    { ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }), url: ref.canonicalUrl },
    pullRequestSnapshot,
  )
  const stored = await upsert(ctx, ref, after)
  if (after.state !== 'merged')
    throw new RpcError('OutcomeUnknown', 'Merge was not confirmed by a fresh platform view', {
      cliSucceeded: executed.cliSucceeded,
    })

  const content = `Pull request merged: ${ref.canonicalUrl}`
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
  }
}

export function registerPullRequestRoutes(register: Register) {
  register('pullRequest/view', view)
  register('pullRequest/merge', merge)
}
