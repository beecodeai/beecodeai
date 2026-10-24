import { eq } from 'drizzle-orm'
import { objectNotFound } from './business-shared.js'
import { attachments, repos, sessions, taskEvents, tasks } from './db/schema.js'
import { canReadTeam, isTaskOwnerCandidate, type RepoReadActor } from './repo-visibility.js'
import { RpcError } from './rpc.js'
import { isIndexableAttachment } from './search/attachment-text.js'
import { enqueueSearchRefreshes } from './search/search-outbox.js'
import type { LockedTask, TaskTransaction } from './task-events.js'

/**
 * 任务换库的唯一实现（task/update 在事务内调用）。
 *
 * 只允许「未分配执行者且从未有过会话」的任务换库：一旦分配执行者或拥有过会话，
 * 执行环境（workdir/会话/凭证物化）已建立，禁止换库，要换只能新建任务。
 * 写入 repoId 时清掉执行态字段（特权 / 自动跟进），并对任务与全部事件重建搜索索引。
 * 调用方保证 targetRepoId 与 task.repoId 不同。
 */
export async function applyRepoChange(
  tx: TaskTransaction,
  actor: RepoReadActor,
  task: LockedTask,
  targetRepoId: number,
): Promise<void> {
  const [targetRepo] = await tx
    .select({
      id: repos.id,
      repoType: repos.repoType,
      teamId: repos.teamId,
      deletedAt: repos.deletedAt,
    })
    .from(repos)
    .where(eq(repos.id, targetRepoId))
    .limit(1)
    .for('update')
  if (!targetRepo || targetRepo.repoType === 'systemTest' || targetRepo.deletedAt !== null)
    objectNotFound('repo', targetRepoId)
  // 在锁定的 task 行上重读当前团队，避免与 repo 改归属并发时把任务换到别的团队。
  const [currentTask] = await tx
    .select({ teamId: tasks.teamId })
    .from(tasks)
    .where(eq(tasks.id, task.id))
    .for('update')
  const teamId = Number(currentTask?.teamId ?? task.teamId)
  if (!(await canReadTeam(tx, actor, teamId)))
    throw new RpcError('PermissionDenied', '你没有权限更换该任务的代码库')
  if (Number(targetRepo.teamId) !== teamId)
    throw new RpcError('RepoNotInTeam', '目标代码库不属于该任务团队')
  if (!(await canReadTeam(tx, actor, Number(targetRepo.teamId))))
    throw new RpcError('PermissionDenied', '你没有权限将任务移入该代码库')
  const currentSessions = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.taskId, task.id))
  if (task.executorAgentId !== null || currentSessions.length > 0)
    throw new RpcError('InvalidParams', '任务一旦分配执行者或拥有对话，就不能更换代码库')
  const ownerUserId = task.ownerUserId === null ? null : Number(task.ownerUserId)
  if (
    ownerUserId !== null &&
    (!(await isTaskOwnerCandidate(tx, teamId, ownerUserId)) ||
      !(await isTaskOwnerCandidate(tx, Number(targetRepo.teamId), ownerUserId)))
  )
    throw new RpcError('InvalidParams', '任务负责人必须同时能访问变更前后的两个代码库')
  const [changed] = await tx
    .update(tasks)
    .set({
      repoId: targetRepoId,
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
}
