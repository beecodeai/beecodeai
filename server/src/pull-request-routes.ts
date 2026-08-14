import { z } from 'zod'
import { getRow, objectNotFound, parse, type Register, sql, stamp } from './business-shared.js'
import { DaemonClientError } from './daemon-client.js'
import { mergeResult, pullRequestSnapshot, type Ref, resolveUrl } from './pull-request-contract.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { appendEvent } from './task-events.js'

const PR_MERGE_DAEMON_TIMEOUT_MS = 25_000

function target(ctx: Parameters<RpcHandler>[0], taskId: string) {
  const db = sql(ctx),
    task = getRow(db, 'tasks', taskId)
  if (!task) objectNotFound('task', taskId)
  if (!task.executorAgentId) throw new RpcError('SessionNotFound', 'Task has no executor Session')
  const rows = db
    .prepare(
      `SELECT s.id,c.daemonEndpoint,c.deletedAt FROM sessions s JOIN computers c ON c.id=s.computerId WHERE s.taskId=? AND s.agentId=? AND s.desiredState='active'`,
    )
    .all(taskId, task.executorAgentId) as Array<{
    id: string
    daemonEndpoint: string | null
    deletedAt: number | null
  }>
  if (rows.length !== 1)
    throw new RpcError('SessionNotFound', 'Task has no unique executor Session')
  const row = rows[0] as (typeof rows)[number]
  if (row.deletedAt !== null) throw new RpcError('ComputerDeleted', 'Computer is deleted')
  if (!row.daemonEndpoint) throw new RpcError('ComputerOffline', 'Computer is offline')
  return { task, sessionId: row.id, endpoint: row.daemonEndpoint }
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
  } catch (e) {
    if (e instanceof DaemonClientError) {
      if (e.code === 'ComputerOffline') throw new RpcError('ComputerOffline', e.message)
      if (e.code === 'InvalidDaemonResponse' || e.code === 'DaemonRpcError')
        throw new RpcError('InvalidDaemonResponse', e.message)
      throw new RpcError('OutcomeUnknown', 'Pull request operation outcome is unknown')
    }
    throw e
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
    lastRefreshedAt,
  }
}
function upsert(
  ctx: Parameters<RpcHandler>[0],
  ref: Ref,
  snapshot: z.infer<typeof pullRequestSnapshot>,
) {
  const at = stamp()
  sql(ctx)
    .prepare(`INSERT INTO pullRequests(canonicalUrl,platform,host,repositoryPath,number,title,state,author,isDraft,headLabel,baseLabel,mergeState,platformUpdatedAt,createdAt,lastRefreshedAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(canonicalUrl) DO UPDATE SET title=excluded.title,state=excluded.state,author=excluded.author,isDraft=excluded.isDraft,headLabel=excluded.headLabel,baseLabel=excluded.baseLabel,mergeState=excluded.mergeState,platformUpdatedAt=excluded.platformUpdatedAt,lastRefreshedAt=excluded.lastRefreshedAt`)
    .run(
      ref.canonicalUrl,
      ref.platform,
      ref.host,
      ref.repositoryPath,
      ref.number,
      snapshot.title,
      snapshot.state,
      snapshot.author,
      snapshot.isDraft ? 1 : 0,
      snapshot.head.label,
      snapshot.base.label,
      snapshot.mergeState,
      snapshot.updatedAt,
      at,
      at,
    )
  return snapshotDto(snapshot, at)
}
function isMain(label: string) {
  const s = label.replace(/^\+/, '').replace(/^refs\/heads\//, '')
  return ['main', 'master', 'develop', 'development', 'dev'].includes(s) || s.startsWith('release/')
}
const view: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ taskId: z.string().min(1), url: z.url() }).strict(), raw),
    ref = resolveUrl(p.url),
    t = target(ctx, p.taskId)
  const result = await daemonCall(
    ctx,
    t.endpoint,
    'pullRequest/view',
    { sessionId: t.sessionId, url: ref.canonicalUrl },
    pullRequestSnapshot,
  )
  return upsert(ctx, ref, result)
}
const merge: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ taskId: z.string().min(1), url: z.url() }).strict(), raw),
    ref = resolveUrl(p.url)
  const author = resolveRequestAuthor(ctx),
    firstTarget = target(ctx, p.taskId)
  const before = await daemonCall(
    ctx,
    firstTarget.endpoint,
    'pullRequest/view',
    { sessionId: firstTarget.sessionId, url: ref.canonicalUrl },
    pullRequestSnapshot,
  )
  upsert(ctx, ref, before)
  if (author.type === 'agent') {
    const task = getRow(sql(ctx), 'tasks', p.taskId) as Record<string, unknown>
    if (task.executorAgentId !== author.id || (isMain(before.base.label) && !task.privilegedMode))
      throw new RpcError(
        'PermissionDenied',
        `Target branch ${before.base.label} requires privileged executor`,
      )
  }
  if (before.state === 'merged')
    return {
      outcome: 'merged',
      cliSucceeded: true,
      cliFailureReason: null,
      diagnostic: null,
      snapshot: snapshotDto(before, stamp()),
    }
  const current = target(ctx, p.taskId)
  const executed = await daemonCall(
    ctx,
    current.endpoint,
    'pullRequest/merge',
    { sessionId: current.sessionId, url: ref.canonicalUrl },
    mergeResult,
    PR_MERGE_DAEMON_TIMEOUT_MS,
  )
  const after = await daemonCall(
    ctx,
    current.endpoint,
    'pullRequest/view',
    { sessionId: current.sessionId, url: ref.canonicalUrl },
    pullRequestSnapshot,
  )
  const stored = upsert(ctx, ref, after)
  if (after.state !== 'merged')
    throw new RpcError('OutcomeUnknown', 'Merge was not confirmed by a fresh platform view', {
      cliSucceeded: executed.cliSucceeded,
    })
  const existing = sql(ctx)
    .prepare(
      "SELECT 1 FROM taskEvents WHERE taskId=? AND type='comment' AND authorType='system' AND json_extract(payload,'$.pullRequestUrl')=? LIMIT 1",
    )
    .get(p.taskId, ref.canonicalUrl)
  if (!existing) {
    appendEvent(sql(ctx), {
      taskId: p.taskId,
      type: 'comment',
      payload: {
        content: `Pull request merged: ${ref.canonicalUrl}`,
        pullRequestUrl: ref.canonicalUrl,
      },
      author: { type: 'system', id: null, taskId: null },
    })
    ctx.deps.coordinator.wakeTask(p.taskId)
  }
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
