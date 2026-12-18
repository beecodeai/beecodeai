import { resolveAntigravityCliContext, runAntigravityCommand } from './cli'

export interface AntigravityLoginState {
  state: 'logged-in' | 'none'
  accountName: string | null
}

const LOGIN_STATUS_TIMEOUT_MS = 5_000
const NONE: AntigravityLoginState = { state: 'none', accountName: null }

export function parseAntigravityAccountName(output: string): string | null {
  const email = output.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u)?.[0]
  if (email) return email
  const line = output
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .find((item) => /signed in as/i.test(item))
  return line ? line.replace(/^.*signed in as\s*/iu, '').trim() || null : null
}

/**
 * 用官方 `agy login --status` 探活登录态（只读短命令、有界超时）；
 * 不读也不返回 token，读取失败一律降级为未登录，让用户重新登录。
 */
export async function probeAntigravityLoginState(): Promise<AntigravityLoginState> {
  try {
    const context = await resolveAntigravityCliContext()
    if (!context) return NONE
    const result = await runAntigravityCommand(
      context.executable,
      ['login', '--status'],
      context.env,
      LOGIN_STATUS_TIMEOUT_MS,
    )
    if (result.exitCode !== 0 || result.timedOut) return NONE
    const output = `${result.stdout}\n${result.stderr}`
    return { state: 'logged-in', accountName: parseAntigravityAccountName(output) }
  } catch {
    return NONE
  }
}
