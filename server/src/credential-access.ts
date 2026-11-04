/**
 * 任务凭证的归属 / 可用判定（单一真源）。
 *
 * 三个入口共用这一份规则，各自只负责把事实查出来：
 * - buildCredentialCatalog：会话可用凭证目录；
 * - daemon/credential/materialize：Agent 取用时的判权；
 * - task/getCredentials：任务详情展示的生效凭证。
 *
 * 规则不变量：
 * - 任何凭证都必须先在 tasks.credentialIds 里（declared）；
 * - 任务关闭后授权自动失效（task_closed）；
 * - 任务临时：credentials.taskId == 本任务；
 * - 个人：ownerUserId 非空且账号 active；
 * - 团队：teamId 非空且团队未删除；团队凭证可跨团队授权，不再按任务库判定。
 */
export type CredentialAccessFacts = {
  /** id 是否在 tasks.credentialIds */
  declared: boolean
  taskId: number
  taskOpen: boolean
  /** 团队凭证的团队不存在或已软删；个人/任务临时传 false */
  teamDeleted: boolean
  /** 个人凭证 owner 账号 active；团队/任务临时传 false */
  ownerUserActive: boolean
  /** 凭证自身已软删（task/getCredentials 展示 deleted 行时用） */
  deleted: boolean
}

export type CredentialAccessReason =
  | 'not_declared'
  | 'credential_deleted'
  | 'task_closed'
  | 'task_mismatch'
  | 'team_deleted'
  | 'owner_disabled'

/**
 * 任务未声明该凭证时的统一提示；credential use（materialize）与 credential get/reveal 共用。
 * 缺的是任务授权，不是调用者身份，不要用「需要用户成员/特权执行者」代替。
 */
export const CREDENTIAL_NOT_DECLARED_MESSAGE = '该凭证未授权给本任务'

export type CredentialAccessVerdict = {
  kind: 'team' | 'personal' | 'task'
  usable: boolean
  reason: CredentialAccessReason | null
}

type CredentialAccessRow = {
  taskId: unknown
  teamId: unknown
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
  const kind: CredentialAccessVerdict['kind'] =
    ownerTaskId !== null ? 'task' : nullableNumber(row.teamId) !== null ? 'team' : 'personal'

  if (!facts.declared) return { kind, usable: false, reason: 'not_declared' }
  if (facts.deleted) return { kind, usable: false, reason: 'credential_deleted' }
  if (!facts.taskOpen) return { kind, usable: false, reason: 'task_closed' }

  if (kind === 'task') {
    if (ownerTaskId !== facts.taskId) return { kind, usable: false, reason: 'task_mismatch' }
    return { kind, usable: true, reason: null }
  }
  if (kind === 'team') {
    if (nullableNumber(row.teamId) === null || facts.teamDeleted)
      return { kind, usable: false, reason: 'team_deleted' }
    return { kind, usable: true, reason: null }
  }
  if (nullableNumber(row.ownerUserId) === null || !facts.ownerUserActive)
    return { kind, usable: false, reason: 'owner_disabled' }
  return { kind, usable: true, reason: null }
}
