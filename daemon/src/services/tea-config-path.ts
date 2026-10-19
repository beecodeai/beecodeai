import { homedir } from 'node:os'
import { join } from 'node:path'
import { getBeecodeaiDir } from '../env-config'
import { getLoginEnvironment } from './login-shell'

/**
 * BeeCodeAI 在 tea 登录表里保留的命名空间。
 *
 * 设备 Gitea 身份写/读/清都只用这个前缀的名字（当前是 beecodeai-<host>），
 * clear 也只清这个前缀；用户自己的其它 login（哪怕同 host）不受影响。
 */
export const BEECODEAI_TEA_LOGIN_PREFIX = 'beecodeai-'

/** tea login 名：按 host（hostname[:port]）稳定，重装/换 owner 同名覆盖、不留旧名。 */
export function teaLoginName(host: string): string {
  return BEECODEAI_TEA_LOGIN_PREFIX + host
}

/**
 * tea（adrg/xdg）config.yml 的路径，纯函数、按平台：
 * Linux: $XDG_CONFIG_HOME 或 ~/.config；macOS: ~/Library/Application Support；
 * Windows: %LOCALAPPDATA%（XDG_CONFIG_HOME 存在时优先）。
 */
export function teaConfigPathForEnvironment(
  platform: NodeJS.Platform,
  environment: Readonly<Record<string, string>>,
): string | null {
  const xdg = environment.XDG_CONFIG_HOME?.trim()
  if (xdg) return join(xdg, 'tea', 'config.yml')
  if (platform === 'win32') {
    const localAppData = environment.LOCALAPPDATA?.trim()
    return localAppData ? join(localAppData, 'tea', 'config.yml') : null
  }
  const home = environment.HOME?.trim() || homedir()
  if (!home) return null
  if (platform === 'darwin')
    return join(home, 'Library', 'Application Support', 'tea', 'config.yml')
  return join(home, '.config', 'tea', 'config.yml')
}

/** 用 daemon 运行用户的登录环境解析 tea config 路径（writer 与 adapter 共用）。 */
export async function resolveTeaConfigPath(workdir?: string): Promise<string | null> {
  let environment: Readonly<Record<string, string>>
  try {
    environment = await getLoginEnvironment(workdir ?? getBeecodeaiDir())
  } catch {
    return null
  }
  return teaConfigPathForEnvironment(process.platform, environment)
}
