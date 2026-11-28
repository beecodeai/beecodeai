/**
 * CodeBuddy 登录态：读 CLI 自己的会话文件，不启动 CLI、不产生副作用。
 *
 * 事实来源与 CLI 启动时相同：`<sharedDataPath>/auth/<authentication.id>.info`，
 * 登出标记是同一路径的 `.logged-out`（store 成功会删标记，clean 会把 .info 改名备份并写标记）。
 *
 * 只返回「是否登录 + 账号名」，不读也不返回 token；读取失败一律降级为未登录——
 * 失败方向是「让用户重新登录」，不会把不可用说成可用。
 */
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** CLI 的 authentication.id：不能扫目录，同目录还有 WorkBuddy 等其它产品的会话。 */
export const CODEBUDDY_AUTH_ID = 'Tencent-Cloud.coding-copilot'

export interface CodeBuddyLoginState {
  state: 'logged-in' | 'none'
  /** CLI 的 account.nickname；字段级加密（对象）或缺失时为 null。 */
  accountName: string | null
}

const NONE: CodeBuddyLoginState = { state: 'none', accountName: null }

export interface ReadCodeBuddyLoginStateOptions {
  platform?: NodeJS.Platform
  home?: string
  env?: Readonly<Record<string, string | undefined>>
  now?: number
}

/** CLI 的 sharedDataPath/auth：按平台取 base，再拼 CodeBuddyExtension/Data/Public/auth。 */
export function resolveCodeBuddyAuthDir(options: ReadCodeBuddyLoginStateOptions = {}): string {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? env.HOME ?? env.USERPROFILE ?? homedir()
  const base =
    platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : platform === 'win32'
        ? (env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'))
        : (env.XDG_DATA_HOME ?? join(home, '.local', 'share'))
  return join(base, 'CodeBuddyExtension', 'Data', 'Public', 'auth')
}

export async function readCodeBuddyLoginState(
  options: ReadCodeBuddyLoginStateOptions = {},
): Promise<CodeBuddyLoginState> {
  const dir = resolveCodeBuddyAuthDir(options)
  const file = join(dir, `${CODEBUDDY_AUTH_ID}.info`)

  try {
    if (await exists(`${file}.logged-out`)) return NONE
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
    return parseSession(parsed, options.now ?? Date.now())
  } catch {
    return NONE
  }
}

function parseSession(raw: unknown, now: number): CodeBuddyLoginState {
  if (!isRecord(raw)) return NONE
  const auth = raw.auth
  const account = raw.account
  if (!isRecord(auth) || !isRecord(account)) return NONE
  // refreshExpiresAt 是续期依据；老会话可能只有 expiresAt。
  const expiresAt = readTimestamp(auth.refreshExpiresAt) ?? readTimestamp(auth.expiresAt)
  if (expiresAt !== undefined && expiresAt <= now) return NONE
  return { state: 'logged-in', accountName: readAccountName(account.nickname) }
}

function readTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function readAccountName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
