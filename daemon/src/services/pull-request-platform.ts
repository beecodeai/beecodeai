import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { getLoginEnvironment } from './login-shell'
import { PullRequestCommandError, type PullRequestPlatform } from './pull-request-adapter-types'

const KNOWN_HOSTS: Record<string, PullRequestPlatform> = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
  'gitee.com': 'gitee',
}

/** Compares hostnames, never host:port: a git SSH port differs from the platform HTTP port. */
export function normalizeHostname(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, '')
}

export interface CliHosts {
  github: string[]
  gitlab: string[]
  gitea: string[]
}

export type PlatformSelection =
  | { kind: 'resolved'; platform: PullRequestPlatform }
  | { kind: 'unknown' }
  | { kind: 'ambiguous'; platforms: PullRequestPlatform[] }

/**
 * Resolves the platform for a git remote host. Known public hosts are fixed;
 * self-hosted hosts must match exactly one logged-in CLI (gh/glab/tea).
 */
export function selectPlatform(host: string, hosts: CliHosts): PlatformSelection {
  const normalized = normalizeHostname(host)
  const known = KNOWN_HOSTS[normalized]
  if (known) return { kind: 'resolved', platform: known }
  const matches: PullRequestPlatform[] = []
  if (hosts.github.some((entry) => normalizeHostname(entry) === normalized)) matches.push('github')
  if (hosts.gitlab.some((entry) => normalizeHostname(entry) === normalized)) matches.push('gitlab')
  if (hosts.gitea.some((entry) => normalizeHostname(entry) === normalized)) matches.push('gitea')
  if (matches.length === 1) return { kind: 'resolved', platform: matches[0] }
  if (matches.length === 0) return { kind: 'unknown' }
  return { kind: 'ambiguous', platforms: matches }
}

export function parseGhHosts(raw: string): string[] {
  const parsed = safeYaml(raw)
  return parsed && typeof parsed === 'object' ? Object.keys(parsed) : []
}

export function parseGlabHosts(raw: string): string[] {
  const parsed = safeYaml(raw)
  if (!parsed || typeof parsed !== 'object') return []
  const record = parsed as Record<string, unknown>
  const hosts = record.hosts
  const names =
    hosts && typeof hosts === 'object' && !Array.isArray(hosts) ? Object.keys(hosts) : []
  const defaultHost = typeof record.host === 'string' ? [record.host] : []
  return [...new Set([...names, ...defaultHost])]
}

export function parseTeaHosts(raw: string): string[] {
  const parsed = safeYaml(raw)
  const logins =
    parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).logins : null
  if (!Array.isArray(logins)) return []
  const hosts: string[] = []
  for (const entry of logins) {
    const url = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).url : null
    if (typeof url !== 'string' || url.length === 0) continue
    try {
      hosts.push(new URL(url).host)
    } catch {
      // Ignore malformed login URLs; another login may still match.
    }
  }
  return hosts
}

export async function readCliHosts(
  environment: Readonly<Record<string, string>>,
): Promise<CliHosts> {
  const base =
    environment.XDG_CONFIG_HOME || (environment.HOME ? join(environment.HOME, '.config') : null)
  if (!base) return { github: [], gitlab: [], gitea: [] }
  const [github, gitlab, gitea] = await Promise.all([
    readHostsFile(join(base, 'gh', 'hosts.yml'), parseGhHosts),
    readHostsFile(join(base, 'glab-cli', 'config.yml'), parseGlabHosts),
    readHostsFile(join(base, 'tea', 'config.yml'), parseTeaHosts),
  ])
  return { github, gitlab, gitea }
}

/** Throws a classified PullRequestCommandError when the host has no unique platform. */
export async function resolvePlatformForHost(
  host: string,
  cwd: string,
): Promise<PullRequestPlatform> {
  const environment = await getLoginEnvironment(cwd).catch(() => null)
  const hosts = environment
    ? await readCliHosts(environment)
    : { github: [], gitlab: [], gitea: [] }
  const selection = selectPlatform(host, hosts)
  if (selection.kind === 'resolved') return selection.platform
  if (selection.kind === 'unknown')
    throw new PullRequestCommandError(
      `无法识别 ${host} 的平台：不是已知平台，且没有匹配的 gh/glab/tea 登录`,
      'unauthenticated',
    )
  throw new PullRequestCommandError(
    `${host} 同时匹配多个 Git CLI 登录（${selection.platforms.join('、')}），请清理登录态`,
    'invalid_output',
  )
}

async function readHostsFile(
  path: string,
  parseHosts: (raw: string) => string[],
): Promise<string[]> {
  try {
    return parseHosts(await readFile(path, 'utf8'))
  } catch {
    return []
  }
}

function safeYaml(raw: string): unknown {
  try {
    return parseYaml(raw)
  } catch {
    return null
  }
}
