import { and, eq, isNull } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { repos } from './db/schema.js'

/**
 * 把 Gitea 映射写回代码库行。
 *
 * - 行已软删（deletedAt 非空）时不写，避免删除后又被收敛复活；
 * - 传 expectedName 表示「本轮刚新建/接管了远端仓库」：库名必须仍是收敛开始时读到的值，
 *   否则期间发生过并发改名，写回旧名会让后续执行按旧名再建/再改，最终永久撞名。
 */
export async function writeRepoGiteaMapping(
  db: Pick<ServerOrm, 'update'>,
  params: {
    repoId: number
    expectedName: string | null
    giteaRepoId: number
    giteaRepoName: string
    branch: string
    gitUrl: string
    now: number
  },
): Promise<boolean> {
  const where =
    params.expectedName === null
      ? and(eq(repos.id, params.repoId), isNull(repos.deletedAt))
      : and(
          eq(repos.id, params.repoId),
          isNull(repos.deletedAt),
          eq(repos.name, params.expectedName),
        )
  const rows = await db
    .update(repos)
    .set({
      giteaRepoId: params.giteaRepoId,
      giteaRepoName: params.giteaRepoName,
      branch: params.branch,
      gitUrl: params.gitUrl,
      giteaSyncError: null,
      updatedAt: params.now,
    })
    .where(where)
    .returning({ id: repos.id })
  return rows.length > 0
}
