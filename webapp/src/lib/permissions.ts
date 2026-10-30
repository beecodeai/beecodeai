/**
 * 客户端可操作性判断（唯一实现）。
 *
 * 服务端只返回事实（ownerUserId / scope / frozen / status / teamId），不再下发 can* 派生字段；
 * 这里按「当前登录用户 + 响应事实」推导按钮/入口是否展示。服务端仍独立拒绝越权请求，
 * 因此本文件只服务于 Human Webapp 的展示，不参与授权；Agent CLI 没有 actor 身份事实，不做推断。
 *
 * 前提（与 server 读门一致，见 server/src/repo-read-scope.ts、credential-routes.ts）：
 * - 能拿到团队，说明团队成员或超管；
 * - 能拿到代码库，说明是该库所属团队的成员或超管；
 * - 能拿到凭证，说明个人是本人、团队在当前用户可见团队、任务是本任务。
 * 若以后读门放宽（例如公开库），这里「能打开即可编辑」的判断要同步调整。
 */
import type { CredentialScope } from '@/lib/sdk/modules/credential.js'

export interface PermissionUser {
  id: number
  isSuperAdmin: boolean
}

export interface GovernableTeam {
  ownerUserId: number
}

/** 团队治理 = owner 或超管。团队不存在（列表未就绪）时非超管返回 false。 */
export function canGovernTeam(
  team: GovernableTeam | null | undefined,
  user: PermissionUser | null | undefined,
): boolean {
  if (!user) return false
  if (user.isSuperAdmin) return true
  return team != null && team.ownerUserId === user.id
}

/** 代码库治理 = 所属团队的治理者。超管先短路，不依赖团队列表是否加载。 */
export function canGovernRepo(
  repo: { teamId: number },
  teams: readonly { id: number; ownerUserId: number }[],
  user: PermissionUser | null | undefined,
): boolean {
  if (!user) return false
  if (user.isSuperAdmin) return true
  return canGovernTeam(
    teams.find((team) => team.id === repo.teamId),
    user,
  )
}

export interface CredentialPermissionFacts {
  scope: CredentialScope
  ownerUserId: number | null
  frozen: boolean
}

/**
 * 凭证可管理：任务凭证只读；超管可管理（含冻结凭证的归属/删除处理）；
 * 其余要求未冻结，个人凭证归属本人，团队凭证可读即可（读门已保证团队可见）。
 */
export function canManageCredential(
  credential: CredentialPermissionFacts,
  user: PermissionUser | null | undefined,
): boolean {
  if (!user) return false
  if (credential.scope === 'task') return false
  if (user.isSuperAdmin) return true
  if (credential.frozen) return false
  if (credential.scope === 'personal') return credential.ownerUserId === user.id
  return true
}

/** 凭证可删除：任务凭证有任务访问权即可删；其余同可管理。 */
export function canDeleteCredential(
  credential: CredentialPermissionFacts,
  user: PermissionUser | null | undefined,
): boolean {
  if (!user) return false
  if (credential.scope === 'task') return true
  return canManageCredential(credential, user)
}
