/** Gitea 登录源的 AdminGroup 值；只有产品超管携带。 */
export const OIDC_SUPERADMIN_GROUP = 'beecodeai-superadmin'

/** 承载组成员身份的 claim 名；必须与 Gitea 登录源的 GroupClaimName 一致。 */
export const OIDC_GROUP_CLAIM = 'groups'

/** 产品超管返回站管组；普通用户返回空数组，Gitea 下次登录会同步取消站管。 */
export function groupClaims(isSuperAdmin: boolean): string[] {
  return isSuperAdmin ? [OIDC_SUPERADMIN_GROUP] : []
}

/**
 * preferred_username 生成规则（提案 §4.2）：单射、合法、总长 ≤ 35。
 *
 * account 转小写取 @ 前 local（用户名账号没有 @，取整串）→ 截断 24 → 非 [a-z0-9] 换 '-' →
 * 合并连续 '-' 并去掉首尾 '-' → 空或首字符非 [a-z0-9] 前置 'a' → 追加 '-{userId}'。userId 全局唯一，故结果严格唯一。
 */
export function preferredUsername(account: string, userId: number): string {
  const local = account.toLowerCase().split('@')[0] ?? ''
  const normalized = local
    .slice(0, 24)
    .replace(/[^a-z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  const withPrefix =
    normalized === '' || !/^[a-z0-9]/.test(normalized) ? `a${normalized}` : normalized
  return `${withPrefix}-${userId}`
}
