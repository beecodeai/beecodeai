import { eq } from 'drizzle-orm'
import { objectNotFound } from './business-shared.js'
import { attachments, repos, sessions, taskEvents, tasks, teams } from './db/schema.js'
import { canReadTeam, isTaskOwnerCandidate, type RepoReadActor } from './repo-visibility.js'
import { RpcError } from './rpc.js'
import { isIndexableAttachment } from './search/attachment-text.js'
import { enqueueSearchRefreshes } from './search/search-outbox.js'
import type { LockedTask, TaskTransaction } from './task-events.js'

export interface TaskPlacement {
  teamId?: number
  repoId?: number
}

/**
 * 任务归属（团队/代码库）变更的唯一实现。
 *
 * 只允许「未分配执行者且从未有过会话」的任务变更：一旦分配执行者或拥有过会话，
 * 执行环境（workdir/会话/凭证物化）已建立，禁止变更，要换只能新建任务。
 * 清掉执行态字段（特权 / 自动跟进），并对任务与全部事件重建搜索索引。
 *
 * 不变量：
 * - repoId 非空时必须属于目标团队（RepoNotInTeam）；
 * - 调用者必须能读源团队和目标团队；
 * - 任务负责人必须同时能访问源/目标团队（没有负责人时不约束）。
 */
async function applyTaskPlacement(
  tx: TaskTransaction,
  actor: RepoReadActor,
  task: LockedTask,
  target: TaskPlacement,
): Promise<typeof tasks.$inferSelect> {
  // 不在这里预锁目标库：调用方（workflow-routes）已在同一事务里锁过它，这里再锁是同事务重复加锁。
  // 归属 / 未删除 / 未归档的校验由下面按 nextRepoId 的普通读完成。
  const [current] = await tx
    .select({
      teamId: tasks.teamId,
      repoId: tasks.repoId,
      executorAgentId: tasks.executorAgentId,
    })
    .from(tasks)
    .where(eq(tasks.id, task.id))
  // 前置条件：调用方必须已在同一事务锁住该任务行（lockTaskRows / workflow-routes 的 requiredTask）。
  // 同事务内再锁一次不增加任何跨事务保证，只增加等待面。
  if (!current) objectNotFound('task', task.id)

  const currentTeamId = Number(current.teamId)
  const currentRepoId = Number(current.repoId)
  const nextTeamId = target.teamId ?? currentTeamId
  const nextRepoId = target.repoId ?? currentRepoId

  if (nextTeamId === currentTeamId && nextRepoId === currentRepoId) {
    const [unchanged] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).limit(1)
    if (!unchanged) objectNotFound('task', task.id)
    return unchanged
  }

  if (
    current.executorAgentId !== null ||
    (
      await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.taskId, task.id))
        .limit(1)
    ).length > 0
  )
    throw new RpcError('TaskStarted', '任务已分配执行者或拥有会话，不能更换团队或代码库')

  // 只换团队（没给 repoId）在今天也是必然失败：库只能属于一个团队，换完归属就对不上。
  // 提前拒绝，避免先去锁库再报错，也避免与 repo/delete「锁库 → 锁任务」凑成环。
  if (target.repoId === undefined && nextTeamId !== currentTeamId)
    throw new RpcError('RepoNotInTeam', '目标代码库不属于该任务团队')

  // 普通读：换库时调用方已锁该库；这里只做归属 / 未删除 / 未归档校验。
  const [targetRepo] = await tx
    .select({
      id: repos.id,
      teamId: repos.teamId,
      deletedAt: repos.deletedAt,
      archivedAt: repos.archivedAt,
    })
    .from(repos)
    .where(eq(repos.id, nextRepoId))
    .limit(1)
  if (!targetRepo || targetRepo.deletedAt !== null) objectNotFound('repo', nextRepoId)
  if (Number(targetRepo.teamId) !== nextTeamId)
    throw new RpcError('RepoNotInTeam', '目标代码库不属于该任务团队')
  if (targetRepo.archivedAt !== null)
    throw new RpcError('RepoArchived', '代码库已归档，不能更换到该代码库')

  // 不锁目标团队：上面的目标库已校验未软删且属于该团队，而「有活库的团队删不掉」，
  // 库锁在手期间团队必然删不掉，因此任务不会被移入正在删除的团队。团队行锁在这里没有
  // 保护对象；保留它就会与 team/removeMember（团队 → 任务）形成反向锁序。
  await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, nextTeamId)).limit(1)

  if (!(await canReadTeam(tx, actor, currentTeamId)))
    throw new RpcError('PermissionDenied', '你没有权限更换该任务的团队或代码库')
  if (!(await canReadTeam(tx, actor, nextTeamId)))
    throw new RpcError('PermissionDenied', '你没有权限将任务移入该团队')

  const ownerUserId = task.ownerUserId === null ? null : Number(task.ownerUserId)
  if (
    ownerUserId !== null &&
    (!(await isTaskOwnerCandidate(tx, currentTeamId, ownerUserId)) ||
      !(await isTaskOwnerCandidate(tx, nextTeamId, ownerUserId)))
  )
    throw new RpcError('InvalidParams', '任务负责人必须同时能访问变更前后的两个团队')

  const [changed] = await tx
    .update(tasks)
    .set({
      teamId: nextTeamId,
      repoId: nextRepoId,
      privilegedMode: false,
      autoFollowUpEnabled: false,
      autoFollowUpLastActivityAt: null,
      updatedAt: Date.now(),
    })
    .where(eq(tasks.id, task.id))
    .returning()
  if (!changed) objectNotFound('task', task.id)
  const eligibleEvents = await tx
    .select({ id: taskEvents.id, content: taskEvents.content })
    .from(taskEvents)
    .where(eq(taskEvents.taskId, task.id))
    .orderBy(taskEvents.id)
    .limit(1_000)
  const eligibleAttachments = await tx
    .select({ id: attachments.id, filename: attachments.filename })
    .from(attachments)
    .where(eq(attachments.taskId, task.id))
  await enqueueSearchRefreshes(
    tx,
    [
      { kind: 'task', sourceId: task.id },
      ...eligibleEvents
        .filter((event) => event.content?.trim())
        .map((event) => ({ kind: 'event' as const, sourceId: event.id })),
      ...eligibleAttachments
        .filter((attachment) => isIndexableAttachment(attachment.filename))
        .map((attachment) => ({ kind: 'attachment' as const, sourceId: attachment.id })),
    ],
    changed.updatedAt,
  )
  return changed
}

/** 任务换库（团队不变）。目标库必须属于任务当前团队。 */
export async function applyRepoChange(
  tx: TaskTransaction,
  actor: RepoReadActor,
  task: LockedTask,
  targetRepoId: number,
): Promise<void> {
  await applyTaskPlacement(tx, actor, task, { repoId: targetRepoId })
}

/** 任务换团队；targetRepoId 省略时保留当前库（必须属于新团队）。 */
export async function applyTeamChange(
  tx: TaskTransaction,
  actor: RepoReadActor,
  task: LockedTask,
  targetTeamId: number,
  targetRepoId?: number,
): Promise<void> {
  await applyTaskPlacement(tx, actor, task, {
    teamId: targetTeamId,
    ...(targetRepoId === undefined ? {} : { repoId: targetRepoId }),
  })
}
