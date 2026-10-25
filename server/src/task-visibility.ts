import { and, eq, isNotNull, notExists, type SQL } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { repos, tasks } from './db/schema.js'

/**
 * 任务所属代码库未软删。
 *
 * 软删代码库在逻辑上等于已删除，其任务也随之视为已删除：任务列表/详情、搜索索引
 * 与所有任务计数共用这一判据，避免「列表看不见但计数还算」的口径漂移。
 */
export function taskRepoNotDeleted(db: ServerOrm): SQL {
  return notExists(
    db
      .select({ id: repos.id })
      .from(repos)
      .where(and(eq(repos.id, tasks.repoId), isNotNull(repos.deletedAt))),
  )
}
