import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { getBeecodeaiDir } from '../env-config'
import { buildForeignCommandInvocation, coreutilPath } from './login-shell'
import { BEECODEAI_TEA_LOGIN_PREFIX, resolveTeaConfigPath } from './tea-config-path'

const execFileAsync = promisify(execFile)
const TEA_SCRATCH_DIR = 'git-cli-scratch'

/**
 * tea probes `git rev-parse --show-toplevel` even for `tea api`, so it must run
 * inside a git repository. Session mode already runs in the task workdir; the
 * global path has no repository, so reuse one lightweight scratch repo.
 */
export async function resolveTeaCommandCwd(): Promise<string> {
  const dir = join(getBeecodeaiDir(), TEA_SCRATCH_DIR)
  await mkdir(dir, { recursive: true })
  if (!existsSync(join(dir, '.git'))) {
    // 产品内部的临时仓：固定用随包 git（接入器 PATH 只有系统目录，裸调 git 解析不到）。
    const invocation = buildForeignCommandInvocation(process.platform, coreutilPath('git'), [
      'init',
      '-q',
    ])
    await execFileAsync(invocation.executable, invocation.args, { cwd: dir })
  }
  return dir
}

/**
 * Resolves the tea login name for a host from the CLI login store.
 * Only the login name is used; the token stays in tea's own credential store.
 */
export function createTeaLoginResolver(workdir?: string): (host: string) => Promise<string | null> {
  return async (host) => {
    const configPath = await resolveTeaConfigPath(workdir)
    if (!configPath) return null
    let raw: string
    try {
      raw = await readFile(configPath, 'utf8')
    } catch {
      return null
    }
    return selectTeaLoginName(raw, host)
  }
}

/**
 * Pure selector for a tea login name by host.
 *
 * 优先级：BeeCodeAI 保留命名空间（beecodeai- 前缀）> default > 先出现。
 * 这样设备 owner 的 login 一定被选中，而不用调 tea login default（会清掉用户其它 default）。
 */
export function selectTeaLoginName(raw: string, host: string): string | null {
  let logins: unknown
  try {
    logins = (parseYaml(raw) as { logins?: unknown } | null)?.logins
  } catch {
    return null
  }
  if (!Array.isArray(logins)) return null
  let matched: { name: string; score: number } | null = null
  for (const entry of logins) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const url = typeof record.url === 'string' ? record.url : null
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (!url || name.length === 0) continue
    let entryHost: string
    try {
      entryHost = new URL(url).host
    } catch {
      continue
    }
    if (entryHost !== host) continue
    const score = name.startsWith(BEECODEAI_TEA_LOGIN_PREFIX) ? 2 : record.default === true ? 1 : 0
    if (!matched || score > matched.score) matched = { name, score }
  }
  return matched?.name ?? null
}
