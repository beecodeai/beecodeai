import { eq } from 'drizzle-orm'
import { computers, workfiles } from './db/schema.js'
import { RpcError } from './errors.js'
import {
  canReadTeam,
  type RepoPermissionDb,
  type RepoReadActor,
  taskReadTarget,
} from './repo-visibility.js'
import { parseWorkfileRef, workfileLocationMatches } from './workfile-ref.js'

/**
 * Workfile 读归属：Computer owner ∪ sourceTask 团队/超管；软删库/软删团队一律拒绝（B3）。
 * 跨任务引用按 workfile 自身的 sourceTaskId（来源任务）判，不按引用方任务——
 * 否则任何团队成员把 ref 贴进自己任务即可读，归属判定失效。
 *
 * 可用性跟随任务生命周期：来源任务关闭即不可读（文件要到目录 TTL 清理才消失，不能等
 * daemon 退化成「文件不可用 / 电脑离线」）。权限先于关闭态，非成员不借错误差异探知他人 workfile。
 */
export async function assertWorkfileReadable(
  db: RepoPermissionDb,
  row: { ownerUserId: number | null; sourceTaskId: number },
  actor: RepoReadActor,
): Promise<void> {
  const target = await taskReadTarget(db, row.sourceTaskId)
  if (!target || target.repoDeleted || target.teamDeleted)
    throw new RpcError('PermissionDenied', '你没有访问该工作区文件的权限', undefined, 403)
  const ownsComputer = row.ownerUserId !== null && Number(row.ownerUserId) === actor.userId
  if (!actor.isSuperAdmin && !ownsComputer) {
    if (target.teamIsSystem)
      throw new RpcError('PermissionDenied', '你没有访问该工作区文件的权限', undefined, 403)
    if (!(await canReadTeam(db, actor, target.teamId)))
      throw new RpcError('PermissionDenied', '你没有访问该工作区文件的权限', undefined, 403)
  }
  if (target.status === 'closed')
    throw new RpcError('WorkfileUnavailable', '任务已关闭，工作区文件已失效')
}

export interface ReadableWorkfile {
  workfile: typeof workfiles.$inferSelect
  /** 文件所属电脑的 owner；归属判定用。 */
  ownerUserId: number | null
  /** 电脑凭据摘要与软删时间；只有取正文前才需要判在线。 */
  tokenHash: Buffer | null
  deletedAt: number | null
}

/**
 * 按引用加载可读的 Workfile：记录存在、归属通过、引用与库中元数据一致。
 *
 * 取元数据（workfile/get）与取正文（workfile/read）共用这一段，保证同一个资源只有一套
 * 归属判定；「电脑是否在线」不属于元数据，由取正文的调用方在拿到 tokenHash/deletedAt 后判。
 */
export async function loadReadableWorkfile(
  db: RepoPermissionDb,
  value: string,
  actor: RepoReadActor,
): Promise<ReadableWorkfile> {
  const location = parseWorkfileRef(value)
  const [row] = await db
    .select({
      workfile: workfiles,
      tokenHash: computers.tokenHash,
      deletedAt: computers.deletedAt,
      ownerUserId: computers.ownerUserId,
    })
    .from(workfiles)
    .leftJoin(computers, eq(computers.id, workfiles.computerId))
    .where(eq(workfiles.id, location.id))
  if (!row) throw new RpcError('ObjectNotFound', '工作区文件不存在')
  // 归属先于 ref 元数据/离线态：非成员不借 409/503 差异探知他人 workfile。
  await assertWorkfileReadable(
    db,
    { ownerUserId: row.ownerUserId, sourceTaskId: row.workfile.sourceTaskId },
    actor,
  )
  if (!workfileLocationMatches(row.workfile, location))
    throw new RpcError('WorkfileReferenceMismatch', '工作区文件引用与元数据不一致')
  return row
}
