import { getServerUrl } from './server-url.js'

/**
 * 账号级本地状态的 scope：Server + 账号。
 *
 * 任务 ID / 草稿都只在单个 Server 内唯一；带上 Server 避免换 Server 后串数据，
 * 带上账号避免同一浏览器换账号后互相看到草稿。
 */
export function getAccountScope(userId: number): string {
  return `${getServerUrl() ?? window.location.origin}:${userId}`
}
