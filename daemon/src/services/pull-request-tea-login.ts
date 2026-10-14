import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { getBeecodeaiDir } from '../env-config'
import { getLoginEnvironment } from './login-shell'

const execFileAsync = promisify(execFile)
const TEA_CONFIG_DIR = 'tea'
const TEA_CONFIG_FILE = 'config.yml'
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
    await execFileAsync('git', ['init', '-q'], { cwd: dir })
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

async function resolveTeaConfigPath(workdir?: string): Promise<string | null> {
  let environment: Readonly<Record<string, string>>
  try {
    environment = await getLoginEnvironment(workdir ?? getBeecodeaiDir())
  } catch {
    return null
  }
  const base =
    environment.XDG_CONFIG_HOME || (environment.HOME ? join(environment.HOME, '.config') : null)
  return base ? join(base, TEA_CONFIG_DIR, TEA_CONFIG_FILE) : null
}

/** Pure selector for a tea login name by host; prefers the default login. */
export function selectTeaLoginName(raw: string, host: string): string | null {
  let logins: unknown
  try {
    logins = (parseYaml(raw) as { logins?: unknown } | null)?.logins
  } catch {
    return null
  }
  if (!Array.isArray(logins)) return null
  let matched: { name: string; isDefault: boolean } | null = null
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
    const isDefault = record.default === true
    if (!matched || (isDefault && !matched.isDefault)) matched = { name, isDefault }
  }
  return matched?.name ?? null
}
