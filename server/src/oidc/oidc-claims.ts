/**
 * preferred_username 生成规则（提案 §4.2）：单射、合法、总长 ≤ 35。
 *
 * email 转小写取 @ 前 local → 截断 24 → 非 [a-z0-9] 换 '-' → 合并连续 '-' 并去掉首尾 '-' →
 * 空或首字符非 [a-z0-9] 前置 'a' → 追加 '-{userId}'。userId 全局唯一，故结果严格唯一。
 */
export function preferredUsername(email: string, userId: number): string {
  const local = email.toLowerCase().split('@')[0] ?? ''
  const normalized = local
    .slice(0, 24)
    .replace(/[^a-z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  const withPrefix =
    normalized === '' || !/^[a-z0-9]/.test(normalized) ? `a${normalized}` : normalized
  return `${withPrefix}-${userId}`
}
