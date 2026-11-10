/**
 * Gitea/OIDC 的 email 边界。
 *
 * Gitea 自动注册要求 OIDC 返回的 email 非空且通过 ValidateEmail
 * （routers/web/auth/oauth.go 的自动注册分支、models/user/user.go 的 CreateUser），
 * 裸用户名会被拒绝。所以用户名账号在适配层补一个合法邮箱；它不落库、不进产品界面、不参与登录。
 * 真实邮箱账号原样使用，不补。
 *
 * 占位域沿用现有值：默认管理员在 Gitea/Git 里的邮箱与历史提交保持不变。
 */
const PLACEHOLDER_EMAIL_DOMAIN = 'beecodeai.local'

export function accountToEmail(account: string): string {
  return account.includes('@') ? account : `${account}@${PLACEHOLDER_EMAIL_DOMAIN}`
}
