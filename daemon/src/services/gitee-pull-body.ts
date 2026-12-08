import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getBeecodeaiDir } from '../env-config'
import { getLoginEnvironment } from './login-shell'
import type {
  PullRequestBodyReadResult,
  ResolvedPullRequestUrl,
} from './pull-request-adapter-types'

const GITEE_API_TIMEOUT_MS = 15_000

export interface GiteePullBodyOptions {
  cwd?: string
  environment?: Readonly<Record<string, string>>
}

/**
 * Reads a Gitee pull request description through the official REST API.
 *
 * The Gitee MCP tool used by the adapter maps its response onto a type without
 * a body field, so the description cannot be read through mcporter. The token
 * is re-used from the existing Gitee login store and only travels in memory:
 * it is never written to disk, logged, or returned to the caller.
 */
export async function readGiteePullBody(
  ref: ResolvedPullRequestUrl,
  options: GiteePullBodyOptions = {},
): Promise<PullRequestBodyReadResult> {
  const cwd = options.cwd ?? getBeecodeaiDir()
  const environment =
    options.environment ??
    (await getLoginEnvironment(cwd).catch(() => ({}) as Readonly<Record<string, string>>))
  const token = await resolveGiteeToken(environment, cwd)
  if (!token) {
    return {
      status: 'unavailable',
      reason: 'unauthenticated',
      detail: '没有可用的 Gitee token：请设置 GITEE_TOKEN，或完成 mcporter 的 gitee 登录',
    }
  }
  const segments = ref.repositoryPath.split('/').filter(Boolean)
  if (segments.length !== 2) {
    return { status: 'unavailable', reason: 'invalid_output', detail: '无效的 Gitee 仓库路径' }
  }
  const url =
    'https://' +
    ref.host +
    '/api/v5/repos/' +
    segments.map((segment) => encodeURIComponent(segment)).join('/') +
    '/pulls/' +
    ref.number
  try {
    const response = await fetch(url, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      signal: AbortSignal.timeout(GITEE_API_TIMEOUT_MS),
    })
    if (!response.ok) return httpFailure(response.status)
    const parsed: unknown = await response.json()
    const body =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).body
        : undefined
    if (typeof body !== 'string') {
      return {
        status: 'unavailable',
        reason: 'invalid_output',
        detail: 'Gitee 返回缺少描述字段',
      }
    }
    return { status: 'available', text: body }
  } catch (error) {
    return transportFailure(error)
  }
}

function httpFailure(status: number): PullRequestBodyReadResult {
  if (status === 401 || status === 403)
    return {
      status: 'unavailable',
      reason: 'unauthenticated',
      detail: 'Gitee 描述回读未认证（HTTP ' + status + '）',
    }
  if (status === 404)
    return {
      status: 'unavailable',
      reason: 'unavailable',
      detail: 'Gitee 变更不存在或没有访问权限（HTTP 404）',
    }
  if (status === 429 || status >= 500)
    return {
      status: 'unavailable',
      reason: 'unavailable',
      detail: 'Gitee 描述回读暂不可用（HTTP ' + status + '）',
    }
  return {
    status: 'unavailable',
    reason: 'rejected',
    detail: 'Gitee 描述回读失败（HTTP ' + status + '）',
  }
}

function transportFailure(error: unknown): PullRequestBodyReadResult {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  if (name === 'TimeoutError' || name === 'AbortError')
    return { status: 'unavailable', reason: 'timeout', detail: 'Gitee 描述回读超时' }
  return {
    status: 'unavailable',
    reason: 'unavailable',
    detail: 'Gitee 描述回读失败：' + message,
  }
}

/** Resolves the Gitee token from the login env or the mcporter config(s). */
export async function resolveGiteeToken(
  environment: Readonly<Record<string, string>>,
  cwd: string,
): Promise<string | null> {
  const direct = environment.GITEE_TOKEN?.trim()
  if (direct) return direct
  const home = environment.HOME?.trim() || homedir()
  for (const path of mcporterConfigCandidates(environment, cwd, home)) {
    const config = await readJsonObject(path)
    const token = findGiteeToken(config, environment)
    if (token) return token
  }
  return null
}

function mcporterConfigCandidates(
  environment: Readonly<Record<string, string>>,
  cwd: string,
  home: string,
): string[] {
  const paths: string[] = []
  const explicit = environment.MCPORTER_CONFIG?.trim()
  if (explicit) paths.push(expandHome(explicit, home))
  const xdg = environment.XDG_CONFIG_HOME?.trim()
  if (xdg) paths.push(join(xdg, 'mcporter', 'mcporter.json'))
  paths.push(join(home, '.mcporter', 'mcporter.json'))
  paths.push(join(cwd, 'config', 'mcporter.json'))
  return [...new Set(paths)]
}

function expandHome(value: string, home: string): string {
  if (value === '~') return home
  if (value.startsWith('~/')) return join(home, value.slice(2))
  return value
}

async function readJsonObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function findGiteeToken(
  config: Record<string, unknown> | null,
  environment: Readonly<Record<string, string>>,
): string | null {
  const servers = config?.mcpServers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null
  const entries = Object.entries(servers as Record<string, unknown>)
  const ordered = [
    ...entries.filter(([name]) => name.toLowerCase() === 'gitee'),
    ...entries.filter(([name]) => name.toLowerCase() !== 'gitee'),
  ]
  for (const [, raw] of ordered) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const server = raw as Record<string, unknown>
    if (!isGiteeServer(server)) continue
    const token = tokenFromServer(server, environment)
    if (token) return token
  }
  return null
}

function isGiteeServer(server: Record<string, unknown>): boolean {
  const baseUrl = typeof server.baseUrl === 'string' ? server.baseUrl : ''
  if (!baseUrl) return false
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'gitee.com' || host.endsWith('.gitee.com')
  } catch {
    return false
  }
}

function tokenFromServer(
  server: Record<string, unknown>,
  environment: Readonly<Record<string, string>>,
): string | null {
  const headers = server.headers
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    const record = headers as Record<string, unknown>
    for (const [name, value] of Object.entries(record)) {
      if (name.toLowerCase() !== 'authorization' || typeof value !== 'string') continue
      const match = /^Bearer\s+(.+)$/i.exec(value.trim())
      if (!match) continue
      const token = expandEnv(match[1].trim(), environment)
      if (token) return token
    }
  }
  const env = server.env
  if (env && typeof env === 'object' && !Array.isArray(env)) {
    const record = env as Record<string, unknown>
    for (const key of ['GITEE_TOKEN', 'GITEE_ACCESS_TOKEN']) {
      const value = record[key]
      if (typeof value === 'string') {
        const token = expandEnv(value.trim(), environment)
        if (token) return token
      }
    }
  }
  if (typeof server.token === 'string') {
    const token = expandEnv(server.token.trim(), environment)
    if (token) return token
  }
  return null
}

function expandEnv(value: string, environment: Readonly<Record<string, string>>): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => environment[name] ?? '')
}
