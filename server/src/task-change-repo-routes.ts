import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema, objectNotFound, parse, type Register } from './business-shared.js'
import { recordTaskChange } from './committed-changes.js'
import { repos, sessions, taskEvents, tasks } from './db/schema.js'
import { canUseRepo, isRepoOwnerCandidate } from './repo-visibility.js'
import { requireResourceActor } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { enqueueSearchRefreshes } from './search/search-outbox.js'
import { taskUserSnapshot } from './task-collaboration.js'
import { lockTaskRows } from './task-events.js'

/**
 * changeRepo：只允许「未分配执行者且从未有过会话」的任务换库。
 * 一旦分配执行者或拥有过会话，执行环境（workdir/会话/凭证物化）已建立，禁止换库；
 * 因此不再需要 reset/abandon/cleanup 那一整套逻辑。
 */
const changeRepo: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z
      .object({
        id: z.number().int().positive(),
        repoId: IdSchema,
        confirmReset: z.boolean().optional(),
      })
      .strict(),
    raw,
  )
  const orm = ctx.deps.db.orm
  const [current] = await orm.select().from(tasks).where(eq(tasks.id, input.id)).limit(1)
  if (!current) objectNotFound('task', input.id)
  // 软删当前库 = 库不存在，与读门/目标库判定一致；canUseRepo 只负责成员/owner
  const [currentRepo] = await orm
    .select({ repoType: repos.repoType, deletedAt: repos.deletedAt })
    .from(repos)
    .where(eq(repos.id, current.repoId))
    .limit(1)
  if (!currentRepo || currentRepo.repoType === 'systemTest' || currentRepo.deletedAt !== null)
    objectNotFound('repo', current.repoId)
  const [target] = await orm.select().from(repos).where(eq(repos.id, input.repoId)).limit(1)
  if (!target || target.repoType === 'systemTest' || target.deletedAt !== null)
    objectNotFound('repo', input.repoId)
  const actor = await requireResourceActor(ctx)
  if (!(await canUseRepo(orm, actor, Number(current.repoId))))
    throw new RpcError('PermissionDenied', '你没有权限更换该任务的代码库')
  if (!(await canUseRepo(orm, actor, input.repoId)))
    throw new RpcError('PermissionDenied', '你没有权限将任务移入该代码库')
  if (current.repoId === input.repoId)
    return {
      task: await taskUserSnapshot(orm, ctx.humanPrincipal?.userId ?? null, current),
      resetRequired: false,
    }
  const [existingSession] = await orm
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.taskId, input.id))
    .limit(1)
  if (current.executorAgentId !== null || existingSession !== undefined)
    throw new RpcError('InvalidParams', '任务一旦分配执行者或拥有会话，就不能更换代码库')

  const updated = await ctx.deps.committedChanges.transaction(orm, async (tx, changes) => {
    const [targetRepo] = await tx
      .select({ id: repos.id, repoType: repos.repoType, deletedAt: repos.deletedAt })
      .from(repos)
      .where(eq(repos.id, input.repoId))
      .limit(1)
      .for('update')
    if (!targetRepo || targetRepo.repoType === 'systemTest' || targetRepo.deletedAt !== null)
      objectNotFound('repo', input.repoId)
    const [task] = await lockTaskRows(tx, [input.id])
    if (!task) objectNotFound('task', input.id)
    const currentSessions = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.taskId, input.id))
    if (task.executorAgentId !== null || currentSessions.length > 0)
      throw new RpcError('ObjectInUse', 'Task execution state changed during Repo change')
    const ownerUserId = task.ownerUserId === null ? null : Number(task.ownerUserId)
    if (
      ownerUserId !== null &&
      (!(await isRepoOwnerCandidate(tx, Number(task.repoId), ownerUserId)) ||
        !(await isRepoOwnerCandidate(tx, Number(targetRepo.id), ownerUserId)))
    )
      throw new RpcError('InvalidParams', '任务负责人必须同时能访问变更前后的两个代码库')
    const [changed] = await tx
      .update(tasks)
      .set({
        repoId: input.repoId,
        privilegedMode: false,
        autoFollowUpEnabled: false,
        autoFollowUpLastActivityAt: null,
        updatedAt: Date.now(),
      })
      .where(eq(tasks.id, input.id))
      .returning()
    if (!changed) objectNotFound('task', input.id)
    const eligibleEvents = await tx
      .select({ id: taskEvents.id, content: taskEvents.content })
      .from(taskEvents)
      .where(eq(taskEvents.taskId, input.id))
      .orderBy(taskEvents.id)
      .limit(1_000)
    await enqueueSearchRefreshes(
      tx,
      [
        { kind: 'task', sourceId: input.id },
        ...eligibleEvents
          .filter((event) => event.content?.trim())
          .map((event) => ({ kind: 'event' as const, sourceId: event.id })),
      ],
      changed.updatedAt,
    )
    recordTaskChange(changes, 'updated', changed)
    return changed
  })
  return {
    task: await taskUserSnapshot(orm, ctx.humanPrincipal?.userId ?? null, updated),
    resetRequired: false,
  }
}

export function registerTaskChangeRepoRoutes(register: Register): void {
  register('task/changeRepo', changeRepo)
}
