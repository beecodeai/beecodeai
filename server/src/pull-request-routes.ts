import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { parse, type Register, stamp } from './business-shared.js'
import { DaemonClientError } from './daemon-client.js'
import { daemonPublicRpcError } from './daemon-error-mapping.js'
import { computers, pullRequests, repos, sessions, taskEvents, tasks } from './db/schema.js'
import {
  mergeResult,
  pullRequestSnapshot,
  pullRequestStatus,
  type Ref,
  resolveUrl,
} from './pull-request-contract.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { recordTaskEvent } from './task-events.js'

async function repoTarget(ctx: Parameters<RpcHandler>[0], taskId: number) {
  const [row] = await ctx.deps.db.orm
    .select({
      task: tasks,
      computerId: repos.computerId,
      daemonEndpoint: computers.daemonEndpoint,
      computerToken: computers.computerToken,
      deletedAt: computers.deletedAt,
    })
    .from(tasks)
    .innerJoin(repos, eq(repos.id, tasks.repoId))
    .leftJoin(computers, eq(computers.id, repos.computerId))
    .where(eq(tasks.id, taskId))
  if (!row)
    throw new RpcError('ObjectNotFound', 'task not found', {
      objectType: 'task',
      objectId: String(taskId),
    })
  if (row.computerId === null || row.daemonEndpoint === null || row.computerToken === null)
    throw new RpcError('ComputerOffline', 'Repository has no available Computer')
  if (row.deletedAt !== null) throw new RpcError('ComputerDeleted', 'Computer is deleted')
  return {
    task: row.task,
    endpoint: row.daemonEndpoint,
    computerToken: row.computerToken,
    sessionId: undefined as number | undefined,
  }
}

async function callerTarget(ctx: Parameters<RpcHandler>[0], taskId: number) {
  if (!ctx.agentPrincipal) return undefined
  const [row] = await ctx.deps.db.orm
    .select({
      task: tasks,
      desiredState: sessions.desiredState,
      daemonEndpoint: computers.daemonEndpoint,
      computerToken: computers.computerToken,
      deletedAt: computers.deletedAt,
    })
    .from(sessions)
    .innerJoin(computers, eq(computers.id, sessions.computerId))
    .innerJoin(tasks, eq(tasks.id, taskId))
    .where(and(eq(sessions.id, ctx.agentPrincipal.sessionId), eq(sessions.taskId, taskId)))
  if (row?.desiredState !== 'active')
    throw new RpcError('SessionNotFound', 'Session not found', {
      sessionId: ctx.agentPrincipal.sessionId,
    })
  if (row.deletedAt !== null) throw new RpcError('ComputerDeleted', 'Computer is deleted')
  if (!row.daemonEndpoint || !row.computerToken)
    throw new RpcError('ComputerOffline', 'Computer is offline')
  return {
    task: row.task,
    endpoint: row.daemonEndpoint,
    computerToken: row.computerToken,
    sessionId: ctx.agentPrincipal.sessionId,
  }
}

async function daemonCall<T>(
  ctx: Parameters<RpcHandler>[0],
  endpoint: string,
  computerToken: string,
  action: string,
  body: unknown,
  schema: z.ZodType<T>,
): Promise<T> {
  try {
    return await ctx.deps.daemonClient.transient(
      endpoint,
      computerToken,
      action,
      body,
      schema,
      ctx.requestId,
    )
  } catch (error) {
    if (error instanceof DaemonClientError) {
      const publicError = daemonPublicRpcError(error)
      if (publicError) throw publicError
      if (error.code === 'ComputerOffline') throw new RpcError('ComputerOffline', error.message)
      if (error.code === 'InvalidDaemonResponse')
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
  const current = (await callerTarget(ctx, p.taskId)) ?? (await repoTarget(ctx, p.taskId))
  const result = await daemonCall(
    ctx,
    current.endpoint,
    current.computerToken,
    'pullRequest/view',
    {
      ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
      url: ref.canonicalUrl,
    },
    pullRequestSnapshot,
  )
  return upsert(ctx, ref, result)
}

const merge: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ taskId: z.number().int().positive(), url: z.url() }).strict(), raw)
  const ref = resolveUrl(p.url)
  const current = (await callerTarget(ctx, p.taskId)) ?? (await repoTarget(ctx, p.taskId))
  const status = await daemonCall(
    ctx,
    current.endpoint,
    current.computerToken,
    'pullRequest/status',
    {
      ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
      url: ref.canonicalUrl,
    },
    pullRequestStatus,
  )
  await mayMerge(ctx, current.task, status.base.label)
  if (status.state === 'merged') {
    const snapshot = await daemonCall(
      ctx,
      current.endpoint,
      current.computerToken,
      'pullRequest/view',
      {
        ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
        url: ref.canonicalUrl,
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
    }
  }

  const executed = await daemonCall(
    ctx,
    current.endpoint,
    current.computerToken,
    'pullRequest/merge',
    {
      ...(current.sessionId === undefined ? {} : { sessionId: current.sessionId }),
      url: ref.canonicalUrl,
    },
    mergeResult,
  )
  const stored = await upsert(ctx, ref, executed.snapshot)
  if (executed.snapshot.state !== 'merged')
    throw new RpcError('OutcomeUnknown', 'Merge was not confirmed by a fresh platform view', {
      cliSucceeded: executed.cliSucceeded,
    })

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
  }
}

export function registerPullRequestRoutes(register: Register) {
  register('pullRequest/view', view)
  register('pullRequest/merge', merge)
}
