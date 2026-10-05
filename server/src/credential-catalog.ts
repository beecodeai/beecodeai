import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { repoCredentialIdsMap } from './business-shared.js'
import type { ServerOrm } from './db/database.js'
import { credentialFiles, credentialRepos, credentials, repos, users } from './db/schema.js'
import type { SecretBox } from './secret-box.js'
import { SECRET_AAD } from './secret-fields.js'

export type CredentialCatalogScope = 'repo' | 'personal' | 'task'
export type CredentialCatalogSource = 'auto' | 'declared' | 'personal' | 'task-scoped'

export type CredentialCatalogEntry = {
  credentialId: number
  scope: CredentialCatalogScope
  source: CredentialCatalogSource
  name: string
  description: string
  instructions: string
  envKeys: string[]
  files: string[]
}

/** 从 envText 提取变量名（不返回值）；与 daemon/credential/materialize 同一规则。 */
export function parseEnvKeys(envText: string): string[] {
  return envText
    .split('\n')
    .map((line) => line.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/)?.[1])
    .filter((key): key is string => Boolean(key))
}

/**
 * 本会话「可用凭证」目录（只含元数据，无 envText / 文件正文）。口径与 daemon/credential/materialize 一致：
 * - 库级：本任务库 ON 的自动带上；或已声明且共享到本任务库；
 * - 任务作用域：taskId == 本任务；
 * - 个人：owner == Computer owner 且 owner 状态 active；
 * - OFF 且未声明的库共享凭证不进 catalog；不可用（未共享/已删/冻结/跨任务）不进来。
 */
export async function buildCredentialCatalog(
  db: ServerOrm,
  box: SecretBox,
  params: {
    taskId: number
    taskRepoId: number
    computerOwnerId: number | null
    declaredIds: number[]
  },
): Promise<CredentialCatalogEntry[]> {
  const { taskId, taskRepoId, computerOwnerId, declaredIds } = params
  const autoIds = (await repoCredentialIdsMap(db, [taskRepoId])).get(taskRepoId) ?? []
  const autoSet = new Set(autoIds)
  const sharedRows = await db
    .select({ credentialId: credentialRepos.credentialId })
    .from(credentialRepos)
    .where(eq(credentialRepos.repoId, taskRepoId))
  const shared = new Set(sharedRows.map((row) => Number(row.credentialId)))
  const candidateIds = new Set<number>([...autoIds, ...declaredIds])
  const [taskScopedRows, personalRows] = await Promise.all([
    db
      .select({ id: credentials.id })
      .from(credentials)
      .where(and(eq(credentials.taskId, taskId), isNull(credentials.deletedAt))),
    computerOwnerId === null
      ? Promise.resolve([] as Array<{ id: unknown }>)
      : db
          .select({ id: credentials.id })
          .from(credentials)
          .innerJoin(users, eq(users.id, credentials.ownerUserId))
          .where(
            and(
              eq(credentials.ownerUserId, computerOwnerId),
              isNull(credentials.deletedAt),
              eq(users.status, 'active'),
            ),
          ),
  ])
  for (const row of [...taskScopedRows, ...personalRows]) candidateIds.add(Number(row.id))
  if (candidateIds.size === 0) return []
  const ids = [...candidateIds]
  const [rows, fileRows] = await Promise.all([
    db
      .select()
      .from(credentials)
      .where(and(inArray(credentials.id, ids), isNull(credentials.deletedAt))),
    db
      .select({ credentialId: credentialFiles.credentialId, name: credentialFiles.name })
      .from(credentialFiles)
      .where(inArray(credentialFiles.credentialId, ids))
      .orderBy(asc(credentialFiles.name)),
  ])
  const filesBy = new Map<number, string[]>()
  for (const file of fileRows) {
    const key = Number(file.credentialId)
    const list = filesBy.get(key)
    if (list) list.push(String(file.name))
    else filesBy.set(key, [String(file.name)])
  }
  const ownerRepoIds = [
    ...new Set(
      rows
        .map((row) => (row.repoId === null || row.repoId === undefined ? null : Number(row.repoId)))
        .filter((repoId): repoId is number => repoId !== null),
    ),
  ]
  const liveRepoRows = ownerRepoIds.length
    ? await db
        .select({ id: repos.id })
        .from(repos)
        .where(and(inArray(repos.id, ownerRepoIds), isNull(repos.deletedAt)))
    : []
  const liveRepos = new Set(liveRepoRows.map((row) => Number(row.id)))
  const entries: CredentialCatalogEntry[] = []
  for (const row of rows) {
    const id = Number(row.id)
    const ownerTaskId = row.taskId === null || row.taskId === undefined ? null : Number(row.taskId)
    const ownerRepoId = row.repoId === null ? null : Number(row.repoId)
    const ownerUserId = row.ownerUserId === null ? null : Number(row.ownerUserId)
    let scope: CredentialCatalogScope
    let source: CredentialCatalogSource
    if (ownerTaskId !== null) {
      if (ownerTaskId !== taskId) continue
      scope = 'task'
      source = 'task-scoped'
    } else if (ownerRepoId === null) {
      if (ownerUserId === null || ownerUserId !== computerOwnerId) continue
      scope = 'personal'
      source = 'personal'
    } else {
      // 与 repoCredentialIdsMap 一致：owner 库已删的库凭证视为冻结，不进 catalog。
      if (!liveRepos.has(ownerRepoId)) continue
      if (ownerRepoId !== taskRepoId && !shared.has(id)) continue
      scope = 'repo'
      source = autoSet.has(id) ? 'auto' : 'declared'
    }
    const envText = box.open(SECRET_AAD.credentialsEnvText, String(row.envText))
    entries.push({
      credentialId: id,
      scope,
      source,
      name: String(row.name),
      description: String(row.description),
      instructions: String(row.instructions),
      envKeys: parseEnvKeys(envText),
      files: filesBy.get(id) ?? [],
    })
  }
  entries.sort((a, b) => a.credentialId - b.credentialId)
  return entries
}
