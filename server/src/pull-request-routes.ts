import { z } from 'zod'
import {
  getRow,
  objectNotFound,
  parse,
  type Register,
  sql,
  stamp,
  strict,
  stringArray,
} from './business-shared.js'
import { DaemonClientError } from './daemon-client.js'
import {
  mergeResult,
  pullRequestSnapshot,
  type Ref,
  repoIdentity,
  resolveUrl,
} from './pull-request-contract.js'
import { resolveRequestAuthor } from './request-author-context.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { appendEvent } from './task-events.js'

function target(ctx: Parameters<RpcHandler>[0], taskId: string, ref: Ref) {
  const db = sql(ctx),
    task = getRow(db, 'tasks', taskId)
  if (!task) objectNotFound('task', taskId)
  const repoIds = [String(task.repo_id), ...stringArray(task.referenced_repo_ids)]
  const repos = repoIds.map((id) => getRow(db, 'repos', id)).filter(Boolean) as Record<
    string,
    unknown
  >[]
  if (
    !repos.some((r) => {
      const id = r.git_url ? repoIdentity(String(r.git_url)) : null
      return (
        id?.host === ref.host.toLowerCase() &&
        id.path.toLowerCase() === ref.repositoryPath.toLowerCase()
      )
    })
  )
    throw new RpcError('PermissionDenied', 'Pull request repository is not visible to Task')
  if (!task.executor_agent_id) throw new RpcError('SessionNotFound', 'Task has no executor Session')
  const rows = db
    .prepare(
      `SELECT s.id,c.daemon_endpoint,c.deleted_at FROM sessions s JOIN computers c ON c.id=s.computer_id WHERE s.task_id=? AND s.agent_id=? AND s.desired_state='active'`,
    )
    .all(taskId, task.executor_agent_id) as Array<{
    id: string
    daemon_endpoint: string | null
    deleted_at: number | null
  }>
  if (rows.length !== 1)
    throw new RpcError('SessionNotFound', 'Task has no unique executor Session')
  const row = rows[0] as (typeof rows)[number]
  if (row.deleted_at !== null) throw new RpcError('ComputerDeleted', 'Computer is deleted')
  if (!row.daemon_endpoint) throw new RpcError('ComputerOffline', 'Computer is offline')
  return { task, sessionId: row.id, endpoint: row.daemon_endpoint }
}
async function daemonCall<T>(
  ctx: Parameters<RpcHandler>[0],
  endpoint: string,
  action: string,
  body: unknown,
  schema: z.ZodType<T>,
): Promise<T> {
  try {
    return await ctx.deps.daemonClient.transient(endpoint, action, body, schema, ctx.requestId)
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
function upsert(
  ctx: Parameters<RpcHandler>[0],
  ref: Ref,
  snapshot: z.infer<typeof pullRequestSnapshot>,
) {
  const at = stamp()
  sql(ctx)
    .prepare(`INSERT INTO pull_requests(canonical_url,platform,host,repository_path,number,title,state,author,is_draft,head_label,base_label,merge_state,platform_updated_at,created_at,last_refreshed_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(canonical_url) DO UPDATE SET title=excluded.title,state=excluded.state,author=excluded.author,is_draft=excluded.is_draft,head_label=excluded.head_label,base_label=excluded.base_label,merge_state=excluded.merge_state,platform_updated_at=excluded.platform_updated_at,last_refreshed_at=excluded.last_refreshed_at`)
    .run(
      ref.canonicalUrl,
      ref.platform,
      ref.host,
      ref.repositoryPath,
      ref.number,
      snapshot.title,
      snapshot.state,
      snapshot.author,
      snapshot.is_draft ? 1 : 0,
      snapshot.head.label,
      snapshot.base.label,
      snapshot.merge_state,
      snapshot.updated_at,
      at,
      at,
    )
  return { ...snapshot, last_refreshed_at: at }
}
function isMain(label: string) {
  const s = label.replace(/^\+/, '').replace(/^refs\/heads\//, '')
  return ['main', 'master', 'develop', 'development', 'dev'].includes(s) || s.startsWith('release/')
}
function authorizeAgent(ctx: Parameters<RpcHandler>[0], taskId: string) {
  const author = resolveRequestAuthor(ctx)
  if (author.type !== 'agent') return author
  const task = getRow(sql(ctx), 'tasks', taskId)
  if (
    !task ||
    author.taskId !== taskId ||
    task.status !== 'open' ||
    !stringArray(task.agent_ids).includes(String(author.id)) ||
    task.executor_agent_id !== author.id
  )
    throw new RpcError('PermissionDenied', 'Only the active Task executor may merge')
  return author
}
const view: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ task_id: z.string().min(1), url: z.url() }), raw),
    ref = resolveUrl(p.url),
    t = target(ctx, p.task_id, ref)
  const result = await daemonCall(
    ctx,
    t.endpoint,
    'pull-request/view',
    { session_id: t.sessionId, url: ref.canonicalUrl },
    pullRequestSnapshot,
  )
  return upsert(ctx, ref, result)
}
const merge: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ task_id: z.string().min(1), url: z.url() }), raw),
    ref = resolveUrl(p.url)
  const author = authorizeAgent(ctx, p.task_id),
    firstTarget = target(ctx, p.task_id, ref)
  const before = await daemonCall(
    ctx,
    firstTarget.endpoint,
    'pull-request/view',
    { session_id: firstTarget.sessionId, url: ref.canonicalUrl },
    pullRequestSnapshot,
  )
  upsert(ctx, ref, before)
  if (before.state === 'merged')
    return {
      outcome: 'merged',
      cli_succeeded: true,
      cli_failure_reason: null,
      diagnostic: null,
      snapshot: { ...before, last_refreshed_at: stamp() },
    }
  const current = target(ctx, p.task_id, ref)
  if (author.type === 'agent') {
    const task = getRow(sql(ctx), 'tasks', p.task_id) as Record<string, unknown>
    if (
      task.status !== 'open' ||
      task.executor_agent_id !== author.id ||
      !stringArray(task.agent_ids).includes(String(author.id)) ||
      (isMain(before.base.label) && !task.privileged_mode)
    )
      throw new RpcError(
        'PermissionDenied',
        `Target branch ${before.base.label} requires privileged executor`,
      )
  }
  const executed = await daemonCall(
    ctx,
    current.endpoint,
    'pull-request/merge',
    { session_id: current.sessionId, url: ref.canonicalUrl },
    mergeResult,
  )
  const after = await daemonCall(
    ctx,
    current.endpoint,
    'pull-request/view',
    { session_id: current.sessionId, url: ref.canonicalUrl },
    pullRequestSnapshot,
  )
  const stored = upsert(ctx, ref, after)
  if (after.state !== 'merged')
    throw new RpcError('OutcomeUnknown', 'Merge was not confirmed by a fresh platform view', {
      cli_succeeded: executed.cli_succeeded,
    })
  const existing = sql(ctx)
    .prepare(
      "SELECT 1 FROM task_events WHERE task_id=? AND type='comment' AND author_type='system' AND json_extract(payload,'$.pull_request_url')=? LIMIT 1",
    )
    .get(p.task_id, ref.canonicalUrl)
  if (!existing) {
    appendEvent(sql(ctx), {
      taskId: p.task_id,
      type: 'comment',
      payload: {
        content: `Pull request merged: ${ref.canonicalUrl}`,
        pull_request_url: ref.canonicalUrl,
      },
      author: { type: 'system', id: null, taskId: null },
    })
    ctx.deps.coordinator.wakeTask(p.task_id)
  }
  return { ...executed, outcome: 'merged', snapshot: stored }
}
export function registerPullRequestRoutes(register: Register) {
  register('pull-request/view', view)
  register('pull-request/merge', merge)
}
