import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { repoCredentialIdsMap } from './business-shared.js'
import { judgeCredentialAccess } from './credential-access.js'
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

/** .env 行的单一规则：空行、# 注释，或 [export ]KEY=VALUE。变量名提取与写入校验共用。 */
const ENV_TEXT_LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/

/** 该行是否属于 .env：空行、注释行，或变量赋值行。 */
export function isEnvTextLine(line: string): boolean {
  const trimmed = line.trim()
  return trimmed === '' || trimmed.startsWith('#') || ENV_TEXT_LINE.test(trimmed)
}

/** 从 envText 提取变量名（不返回值）；与 daemon/credential/materialize 同一规则。 */
export function parseEnvKeys(envText: string): string[] {
  return envText
    .split('\n')
    .map((line) => line.trim().match(ENV_TEXT_LINE)?.[1])
    .filter((key): key is string => Boolean(key))
}

/**
 * 本会话「可用凭证」目录（只含元数据，无 envText / 文件正文）。
 *
 * 归属/可用判定统一走 judgeCredentialAccess（单一真源）：只有 tasks.credentialIds 里的凭证会进来；
 * 已删、未共享、owner 库已删、个人 owner 不符/停用、跨任务都不进来。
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
  const ids = [...new Set(declaredIds.map((id) => Number(id)))]
  if (ids.length === 0) return []
  const autoSet = new Set((await repoCredentialIdsMap(db, [taskRepoId])).get(taskRepoId) ?? [])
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
  const rowIds = rows.map((row) => Number(row.id))
  if (rowIds.length === 0) return []
  const ownerRepoIds = [
    ...new Set(
      rows
        .map((row) => (row.repoId === null || row.repoId === undefined ? null : Number(row.repoId)))
        .filter((repoId): repoId is number => repoId !== null),
    ),
  ]
  const personalOwnerIds = [
    ...new Set(
      rows
        .filter(
          (row) =>
            (row.repoId === null || row.repoId === undefined) &&
            (row.taskId === null || row.taskId === undefined) &&
            row.ownerUserId !== null &&
            row.ownerUserId !== undefined,
        )
        .map((row) => Number(row.ownerUserId)),
    ),
  ]
  const [sharedRows, liveRepoRows, activeOwnerRows] = await Promise.all([
    db
      .select({ credentialId: credentialRepos.credentialId })
      .from(credentialRepos)
      .where(
        and(inArray(credentialRepos.credentialId, rowIds), eq(credentialRepos.repoId, taskRepoId)),
      ),
    ownerRepoIds.length
      ? db
          .select({ id: repos.id })
          .from(repos)
          .where(and(inArray(repos.id, ownerRepoIds), isNull(repos.deletedAt)))
      : Promise.resolve([] as Array<{ id: unknown }>),
    personalOwnerIds.length
      ? db
          .select({ id: users.id })
          .from(users)
          .where(and(inArray(users.id, personalOwnerIds), eq(users.status, 'active')))
      : Promise.resolve([] as Array<{ id: unknown }>),
  ])
  const shared = new Set(sharedRows.map((row) => Number(row.credentialId)))
  const liveRepos = new Set(liveRepoRows.map((row) => Number(row.id)))
  const activeOwners = new Set(activeOwnerRows.map((row) => Number(row.id)))
  const filesBy = new Map<number, string[]>()
  for (const file of fileRows) {
    const key = Number(file.credentialId)
    const list = filesBy.get(key)
    if (list) list.push(String(file.name))
    else filesBy.set(key, [String(file.name)])
  }
  const entries: CredentialCatalogEntry[] = []
  for (const row of rows) {
    const id = Number(row.id)
    const verdict = judgeCredentialAccess(row, {
      declared: true,
      taskId,
      taskRepoId,
      personalOwner: { kind: 'session', computerOwnerId },
      ownerRepoLive: liveRepos.has(Number(row.repoId)),
      sharedToTaskRepo: shared.has(id),
      ownerUserActive: activeOwners.has(Number(row.ownerUserId)),
    })
    if (!verdict.usable) continue
    const scope: CredentialCatalogScope =
      verdict.kind === 'task' ? 'task' : verdict.kind === 'personal' ? 'personal' : 'repo'
    const source: CredentialCatalogSource =
      verdict.kind === 'task'
        ? 'task-scoped'
        : verdict.kind === 'personal'
          ? 'personal'
          : autoSet.has(id)
            ? 'auto'
            : 'declared'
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
