import { humanSessionStore } from './human-session'

/**
 * 服务器身份与客户端启动状态：只用于 client/start 上报，不参与鉴权。
 *
 * - serverId 来自 server/health，按服务器地址缓存；换服务器不会串号。
 * - startupState 按当前地址是否有本地登录凭证判断，不解析令牌内容。
 */

const SERVER_ID_PREFIX = 'beecodeai.serverId:'

function originKey(serverUrl: string): string | null {
  try {
    return new URL(serverUrl).origin
  } catch {
    return null
  }
}

export function readServerId(serverUrl: string | null): string | null {
  if (!serverUrl) return null
  const key = originKey(serverUrl)
  if (!key) return null
  try {
    return localStorage.getItem(SERVER_ID_PREFIX + key)
  } catch {
    return null
  }
}

export function rememberServerId(
  serverUrl: string | null,
  serverId: string | null | undefined,
): void {
  if (!serverUrl || !serverId) return
  const key = originKey(serverUrl)
  if (!key) return
  try {
    localStorage.setItem(SERVER_ID_PREFIX + key, serverId)
  } catch {
    // 存储不可用时只影响下次启动的服务器标识，不影响功能和统计。
  }
}

export type ClientStartupState = 'noServer' | 'signedOut' | 'signedIn'

export async function readStartupState(serverUrl: string | null): Promise<ClientStartupState> {
  if (!serverUrl) return 'noServer'
  const token = await humanSessionStore.get(serverUrl)
  return token ? 'signedIn' : 'signedOut'
}
