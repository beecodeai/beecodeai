import * as gitea from './gitea-repo.js'

/** 全局性 Gitea 错误：命中就不再继续同一轮收敛，直接向上报。 */
const GLOBAL_ERROR_CODES = new Set<gitea.GiteaRepoErrorCode>([
  'gitea_unreachable',
  'gitea_service_token_invalid',
  'gitea_org_no_permission',
  'gitea_not_configured',
  'gitea_config_incomplete',
])

export function isGlobalGiteaError(code: gitea.GiteaRepoErrorCode): boolean {
  return GLOBAL_ERROR_CODES.has(code)
}

export function syncTimeout(): gitea.GiteaRepoError {
  return new gitea.GiteaRepoError('gitea_unreachable', '同步 Gitea 访问超时（20s），请稍后重试。')
}

export function ensureBudget(ctx: gitea.GiteaCallContext): void {
  if (gitea.remainingMs(ctx.deadline) <= 0) throw syncTimeout()
}

/** 单条失败先收集，全局错误直接抛出；同一套策略给仓库和团队收敛共用。 */
export function recordFailure(failures: gitea.GiteaRepoError[], error: unknown): void {
  const repoError = gitea.toGiteaRepoError(error)
  if (isGlobalGiteaError(repoError.code)) throw repoError
  failures.push(repoError)
}
