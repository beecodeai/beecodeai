import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { getLoginEnvironment } from './login-shell'
import { PullRequestCommandError, type PullRequestPlatform } from './pull-request-adapter-types'
import { teaConfigPathForEnvironment } from './tea-config-path'

const KNOWN_HOSTS: Record<string, PullRequestPlatform> = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
  'gitee.com': 'gitee',
}

/** Case-insensitive host, keeping its port when present. */
function normalizeHost(host: string): string {
  return host.trim().toLowerCase()
}

/** Compares hostnames, never host:port: a git SSH port differs from the platform HTTP port. */
export function normalizeHostname(host: string): string {
  return normalizeHost(host).replace(/:\d+$/, '')
}

export interface CliHosts {
  github: string[]
  gitlab: string[]
  gitea: string[]
}

export interface PlatformMatch {
  platform: PullRequestPlatform
  host: string
}

export type PlatformSelection =
  | ({ kind: 'resolved' } & PlatformMatch)
  | { kind: 'unknown' }
  | { kind: 'ambiguous'; matches: PlatformMatch[] }

/**
 * Resolves platform and API host for a git remote or change URL.
 *
 * Known public hosts are fixed. A self-hosted host must match exactly one
 * logged-in CLI (gh/glab/tea): an exact host:port match wins, because a change
 * URL carries the instance port; falling back to the hostname keeps git SSH
 * remotes working when their port differs from the platform HTTP port. Several
 * instances on one hostname without a matching port are ambiguous, never
 * "first wins". The returned host comes from the matching login entry.
 */
export function selectPlatform(host: string, hosts: CliHosts): PlatformSelection {
  const hostWithPort = normalizeHost(host)
  const hostname = normalizeHostname(host)
  const known = KNOWN_HOSTS[hostname]
  if (known) return { kind: 'resolved', platform: known, host: hostname }
  const matches = uniqueMatches([
    ...hosts.github.map((entry) => ({ platform: 'github' as const, host: entry })),
    ...hosts.gitlab.map((entry) => ({ platform: 'gitlab' as const, host: entry })),
    ...hosts.gitea.map((entry) => ({ platform: 'gitea' as const, host: entry })),
  ])
  const exact = matches.filter((match) => normalizeHost(match.host) === hostWithPort)
  if (exact.length > 0) return resolveMatches(exact)
  return resolveMatches(matches.filter((match) => normalizeHostname(match.host) === hostname))
}

/** Duplicate logins for the same platform and host are one instance. */
function uniqueMatches(matches: PlatformMatch[]): PlatformMatch[] {
  const seen = new Set<string>()
  return matches.filter((match) => {
    const key = `${match.platform} ${normalizeHost(match.host)}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function resolveMatches(matches: PlatformMatch[]): PlatformSelection {
  if (matches.length === 1) return { kind: 'resolved', ...matches[0] }
  if (matches.length === 0) return { kind: 'unknown' }
  return { kind: 'ambiguous', matches }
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

/**
 * Reads the gh/glab/tea login stores through the daemon's login environment.
 * gh/glab keep ~/.config on POSIX; tea follows XDG and moves to
 * ~/Library/Application Support on macOS and %LOCALAPPDATA% on Windows, so its
 * path comes from the same platform resolver the Gitea identity config uses.
 */
export async function readCliHosts(
  environment: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): Promise<CliHosts> {
  const base =
    environment.XDG_CONFIG_HOME || (environment.HOME ? join(environment.HOME, '.config') : null)
  const teaPath = teaConfigPathForEnvironment(platform, environment)
  const [github, gitlab, gitea] = await Promise.all([
    base ? readHostsFile(join(base, 'gh', 'hosts.yml'), parseGhHosts) : [],
    base ? readHostsFile(join(base, 'glab-cli', 'config.yml'), parseGlabHosts) : [],
    teaPath ? readHostsFile(teaPath, parseTeaHosts) : [],
  ])
  return { github, gitlab, gitea }
}

/** Throws a classified PullRequestCommandError when the host has no unique platform. */
export async function resolvePlatformForHost(
  host: string,
  cwd: string,
): Promise<{ platform: PullRequestPlatform; host: string }> {
  const environment = await getLoginEnvironment(cwd).catch(() => null)
  const hosts = environment
    ? await readCliHosts(environment)
    : { github: [], gitlab: [], gitea: [] }
  const selection = selectPlatform(host, hosts)
  if (selection.kind === 'resolved') return { platform: selection.platform, host: selection.host }
  if (selection.kind === 'unknown')
    throw new PullRequestCommandError(
      `无法识别 ${host} 的平台：不是已知平台，且没有匹配的 gh/glab/tea 登录`,
      'unauthenticated',
    )
  throw new PullRequestCommandError(
    `${host} 同时匹配多个 Git CLI 登录（${selection.matches
      .map((match) => `${match.platform} ${match.host}`)
      .join('、')}），请在地址中带上端口，或只保留一个登录`,
    'invalid_output',
  )
}

/**
 * The host an environment GitLab token belongs to. GITLAB_HOST is a bare host;
 * GITLAB_URI may be a URL. Returns the bare host (port kept) or '' when unset.
 */
export function readGitlabTokenHost(environment: Readonly<Record<string, string>>): string {
  const raw = (environment.GITLAB_HOST ?? environment.GITLAB_URI ?? '').trim()
  if (raw === '') return ''
  if (raw.includes('://')) {
    try {
      return new URL(raw).host
    } catch {
      return ''
    }
  }
  return raw
}

/**
 * Resolves the platform for create/list, whose target host is the task repository
 * host (not an attacker-controlled URL). A host matching the environment GitLab
 * token host is GitLab without requiring `glab auth login`; everything else keeps
 * the existing CLI-login based resolution.
 */
export async function resolvePullRequestPlatform(
  host: string,
  cwd: string,
): Promise<{ platform: PullRequestPlatform; host: string }> {
  const environment = await getLoginEnvironment(cwd).catch(() => null)
  const anchor = environment ? readGitlabTokenHost(environment) : ''
  if (anchor !== '' && normalizeHostname(host) === normalizeHostname(anchor))
    return { platform: 'gitlab', host: anchor }
  return resolvePlatformForHost(host, cwd)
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
