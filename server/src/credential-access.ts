/**
 * 任务凭证的归属 / 可用判定（单一真源）。
 *
 * 三个入口共用这一份规则，各自只负责把事实查出来：
 * - buildCredentialCatalog：会话可用凭证目录；
 * - daemon/credential/materialize：Agent 取用时的判权；
 * - task/getCredentials：任务详情展示的生效凭证。
 *
 * 规则不变量（与历史实现逐条对齐）：
 * - 任何凭证都必须先在 tasks.credentialIds 里（declared）；
 * - 任务临时：credentials.taskId == 本任务；
 * - 个人：ownerUserId 非空且账号 active；会话口径还要求 owner == 执行电脑 owner；
 * - 库：owner 库未软删，且 owner 库就是本任务库或已共享到本任务库。
 */

export type CredentialAccessFacts = {
  /** id 是否在 tasks.credentialIds */
  declared: boolean
  taskId: number
  taskRepoId: number
  /**
   * 'session'：执行会话口径，个人凭证必须 owner == computerOwnerId（computerOwnerId 为 null 一律不匹配）；
   * 'display'：详情展示口径，个人凭证只校验 owner active。
   */
  personalOwner: { kind: 'session'; computerOwnerId: number | null } | { kind: 'display' }
  /** owner 库（row.repoId）未软删 */
  ownerRepoLive: boolean
  /** credentialRepos(credentialId, taskRepoId) 存在 */
  sharedToTaskRepo: boolean
  /** 个人凭证 owner 账号 active */
  ownerUserActive: boolean
}

export type CredentialAccessReason =
  | 'not_declared'
  | 'task_mismatch'
  | 'not_shared'
  | 'owner_repo_frozen'
  | 'personal_owner_mismatch'
  | 'personal_owner_disabled'

export type CredentialAccessVerdict = {
  kind: 'repo' | 'personal' | 'task'
  usable: boolean
  reason: CredentialAccessReason | null
}

type CredentialAccessRow = {
  taskId: unknown
  repoId: unknown
  ownerUserId: unknown
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

export function judgeCredentialAccess(
  row: CredentialAccessRow,
  facts: CredentialAccessFacts,
): CredentialAccessVerdict {
  const ownerTaskId = nullableNumber(row.taskId)
  if (ownerTaskId !== null) {
    if (!facts.declared) return { kind: 'task', usable: false, reason: 'not_declared' }
    if (ownerTaskId !== facts.taskId)
      return { kind: 'task', usable: false, reason: 'task_mismatch' }
    return { kind: 'task', usable: true, reason: null }
  }
  const ownerRepoId = nullableNumber(row.repoId)
  if (ownerRepoId === null) {
    const ownerUserId = nullableNumber(row.ownerUserId)
    if (!facts.declared) return { kind: 'personal', usable: false, reason: 'not_declared' }
    if (
      facts.personalOwner.kind === 'session' &&
      (ownerUserId === null || facts.personalOwner.computerOwnerId !== ownerUserId)
    )
      return { kind: 'personal', usable: false, reason: 'personal_owner_mismatch' }
    if (ownerUserId === null || !facts.ownerUserActive)
      return { kind: 'personal', usable: false, reason: 'personal_owner_disabled' }
    return { kind: 'personal', usable: true, reason: null }
  }
  if (!facts.declared) return { kind: 'repo', usable: false, reason: 'not_declared' }
  if (!facts.ownerRepoLive) return { kind: 'repo', usable: false, reason: 'owner_repo_frozen' }
  if (ownerRepoId !== facts.taskRepoId && !facts.sharedToTaskRepo)
    return { kind: 'repo', usable: false, reason: 'not_shared' }
  return { kind: 'repo', usable: true, reason: null }
}
