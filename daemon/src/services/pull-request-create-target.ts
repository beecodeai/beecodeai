import { readGitCommand } from './git-command'
import { PullRequestCommandError, type PullRequestPlatform } from './pull-request-adapter-types'
import { resolvePullRequestPlatform } from './pull-request-platform'

const GIT_READ_TIMEOUT_MS = 15_000

export interface PullRequestCreateTarget {
  host: string
  repositoryPath: string
  platform: PullRequestPlatform
  head: string
  base: string
}

export interface GitRemoteIdentity {
  host: string
  repositoryPath: string
}

export interface CreateTargetDependencies {
  readRemote?: (workdir: string) => Promise<string | null>
  readHead?: (workdir: string) => Promise<string | null>
  readBase?: (workdir: string) => Promise<string | null>
  resolvePlatform?: (
    host: string,
    cwd: string,
  ) => Promise<{ platform: PullRequestPlatform; host: string }>
}

/** Parses https/ssh/scp git remotes into host + owner/repo; no credentials, no platform guess. */
export function parseGitRemote(raw: string): GitRemoteIdentity | null {
  const value = raw.trim()
  if (value.length === 0) return null
  const scp = /^[^@/]+@([^:]+):(.+)$/.exec(value)
  let host: string
  let path: string
  if (scp) {
    host = scp[1] ?? ''
    path = scp[2] ?? ''
  } else {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      return null
    }
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol)) return null
    host = url.host
    path = url.pathname
  }
  const repositoryPath = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  if (!host || !repositoryPath.includes('/')) return null
  return { host, repositoryPath }
}

/**
 * Resolves host/repository/platform and the source/target branches in the
 * Session workdir. Explicit --head/--base overrides skip the git read.
 */
export async function resolveCreateTarget(
  workdir: string,
  overrides: { head?: string; base?: string } = {},
  dependencies: CreateTargetDependencies = {},
): Promise<PullRequestCreateTarget> {
  const readRemote =
    dependencies.readRemote ??
    ((dir: string) => readGitValue(dir, ['config', '--get', 'remote.origin.url']))
  const readHead =
    dependencies.readHead ??
    ((dir: string) => readGitValue(dir, ['rev-parse', '--abbrev-ref', 'HEAD']))
  const readBase = dependencies.readBase ?? readDefaultBranch
  const resolvePlatform = dependencies.resolvePlatform ?? resolvePullRequestPlatform

  const remote = await readRemote(workdir)
  const identity = remote ? parseGitRemote(remote) : null
  if (!identity)
    throw new PullRequestCommandError(
      '无法解析当前工作区的 git remote origin，请确认在任务代码库内',
      'invalid_output',
    )

  const head = overrides.head ?? (await readHead(workdir))
  if (!head || head === 'HEAD')
    throw new PullRequestCommandError(
      '无法确定源分支（当前不在分支上），请用 --head 指定',
      'rejected',
    )

  const base = overrides.base ?? (await readBase(workdir))
  if (!base)
    throw new PullRequestCommandError('无法确定目标分支的默认值，请用 --base 指定', 'rejected')

  // Use the API host from the matching login: a git SSH port differs from the HTTP port.
  const resolved = await resolvePlatform(identity.host, workdir)
  return {
    host: resolved.host,
    repositoryPath: identity.repositoryPath,
    platform: resolved.platform,
    head,
    base,
  }
}

async function readDefaultBranch(workdir: string): Promise<string | null> {
  const symbolic = await readGitValue(workdir, [
    'symbolic-ref',
    '--short',
    'refs/remotes/origin/HEAD',
  ])
  if (symbolic) return symbolic.replace(/^origin\//, '')
  const refs = (await readGitValue(workdir, ['branch', '-r', '--format=%(refname:short)']))
    ?.split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (refs?.includes('origin/main')) return 'main'
  if (refs?.includes('origin/master')) return 'master'
  return null
}

async function readGitValue(workdir: string, args: string[]): Promise<string | null> {
  try {
    const output = await readGitCommand(args, { cwd: workdir, timeoutMs: GIT_READ_TIMEOUT_MS })
    const value = output.trim()
    return value.length > 0 ? value : null
  } catch {
    return null
  }
}
