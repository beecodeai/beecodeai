import { eq } from 'drizzle-orm'
import { tasks } from './db/schema.js'
import { canReadTeam, type RepoReadActor } from './repo-visibility.js'
import { RpcError } from './rpc.js'
import type { TaskTransaction } from './task-events.js'

/**
 * 父任务链接校验（task/create、task/update、task/setParent 共用）。
 *
 * 只做一层校验，不遍历祖先链：
 * - 自指拒绝；
 * - 父任务必须存在且当前 actor 能读父任务所属团队（写侧可见性；clear 不查）；
 * - 父任务必须 open；
 * - 直接父子环 A↔B 拒绝：父任务的 parentTaskId 不能是当前任务。
 *
 * 已知边界：3 层以上的环（A→B→C→A）和并发 A→B / B→A 不保证；
 * 父链接是委派关系，产品读/展示/委派都只走一层，成环不致命，清一条边即可修复。
 * 不要在这里加祖先 walk / 行锁 / advisory：父任务行本来就要读，A↔B 是零额外查询。
 */
export async function assertValidParentLink(
  tx: TaskTransaction,
  actor: RepoReadActor | null,
  taskId: number,
  parentTaskId: number | null,
): Promise<void> {
  if (parentTaskId === null) return
  if (parentTaskId === taskId) throw new RpcError('InvalidParams', '任务不能作为自己的父任务')
  const [parent] = await tx
    .select({
      status: tasks.status,
      parentTaskId: tasks.parentTaskId,
      teamId: tasks.teamId,
    })
    .from(tasks)
    .where(eq(tasks.id, parentTaskId))
    .limit(1)
  if (!parent) throw new RpcError('InvalidParams', '父任务不存在')
  // fail-closed：actor 为空（如 create 未解析出身份）也按无权处理。
  if (!(await canReadTeam(tx, actor, Number(parent.teamId))))
    throw new RpcError('PermissionDenied', '无权访问父任务')
  if (parent.status !== 'open') throw new RpcError('InvalidParams', '父任务已关闭')
  if (parent.parentTaskId === taskId) throw new RpcError('InvalidParams', '父任务关系会形成循环')
}
