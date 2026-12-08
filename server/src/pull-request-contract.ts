import { z } from 'zod'

const inbound = <T extends z.ZodRawShape>(shape: T) => z.object(shape)

const mergeCondition = inbound({
  level: z.enum(['success', 'pending', 'warning', 'blocking']),
  text: z.string().min(1),
  url: z.url().optional(),
  action: z.enum(['update', 'fix_ci', 'resolve_conflict', 'handle']).optional(),
})
const changeSummaryField = z.enum([
  'commitCount',
  'changedFileCount',
  'deletedFileCount',
  'addedLineCount',
  'deletedLineCount',
])
const changeSummary = z.discriminatedUnion('status', [
  inbound({
    status: z.literal('available'),
    commitCount: z.number().int().nonnegative(),
    changedFileCount: z.number().int().nonnegative(),
    deletedFileCount: z.number().int().nonnegative(),
    addedLineCount: z.number().int().nonnegative(),
    deletedLineCount: z.number().int().nonnegative(),
    lowerBoundFields: z.array(changeSummaryField),
  }),
  inbound({ status: z.literal('unavailable'), reason: z.string().trim().min(1) }),
])
const snapshotBase = inbound({
  title: z.string().min(1),
  body: z.string().nullable(),
  state: z.enum(['open', 'closed', 'merged']),
  author: z.string().nullable(),
  isDraft: z.boolean(),
  head: inbound({ label: z.string().min(1), sha: z.string().min(1) }),
  base: inbound({ label: z.string().min(1) }),
  updatedAt: z.number().int(),
  mergeable: z.boolean(),
  mergeState: z.enum(['mergeable', 'checking', 'blocked', 'conflict', 'unknown', 'terminal']),
  mergeConditions: z.array(mergeCondition),
  changeSummary,
})
export const pullRequestSnapshot = snapshotBase.superRefine((s, ctx) => {
  if (s.mergeable !== (s.state === 'open' && s.mergeState === 'mergeable'))
    ctx.addIssue({ code: 'custom', path: ['mergeable'], message: 'inconsistent snapshot' })
  if (s.mergeState === 'mergeable' && s.mergeConditions.some((c) => c.level === 'blocking'))
    ctx.addIssue({ code: 'custom', path: ['mergeConditions'], message: 'inconsistent snapshot' })
  if (
    ['blocked', 'conflict'].includes(s.mergeState) &&
    !s.mergeConditions.some((c) => c.level === 'blocking')
  )
    ctx.addIssue({ code: 'custom', path: ['mergeConditions'], message: 'inconsistent snapshot' })
  if (s.mergeState === 'terminal' && s.mergeConditions.length)
    ctx.addIssue({ code: 'custom', path: ['mergeConditions'], message: 'inconsistent snapshot' })
})
/** Minimal lifecycle facts the merge path needs before executing: one platform call. */
export const pullRequestStatus = inbound({
  state: z.enum(['open', 'closed', 'merged']),
  base: inbound({ label: z.string().min(1) }),
})
/** Daemon create response: the created PR's canonical URL, before the view refresh. */
export const createdPullRequest = inbound({
  canonicalUrl: z.url(),
})
const pullRequestListItem = inbound({
  number: z.number().int().positive(),
  canonicalUrl: z.url(),
  title: z.string().min(1),
  state: z.enum(['open', 'closed', 'merged']),
  isDraft: z.boolean(),
  author: z.string().nullable(),
  headLabel: z.string().min(1),
  baseLabel: z.string().min(1),
  updatedAt: z.number().int(),
})
/** Daemon list response: one platform query, no stored snapshot. */
export const pullRequestList = inbound({
  items: z.array(pullRequestListItem),
  hasMore: z.boolean(),
})
export const mergeResult = inbound({
  outcome: z.enum(['merged', 'not_merged']),
  cliSucceeded: z.boolean(),
  cliFailureReason: z
    .enum([
      'not_installed',
      'unauthenticated',
      'timeout',
      'unavailable',
      'rejected',
      'not_found',
      'invalid_output',
      'output_overflow',
      'unknown',
    ])
    .nullable(),
  diagnostic: z.string().nullable(),
  snapshot: pullRequestSnapshot,
})
export type Ref = {
  platform: 'github' | 'gitlab' | 'gitee' | 'gitea'
  host: string
  repositoryPath: string
  number: number
  canonicalUrl: string
}
export function resolvePullRequestUrl(raw: string): Ref | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null
  const segments = url.pathname.split('/').filter(Boolean)
  const number = positiveInteger(segments.at(-1))
  if (number === null) return null
  let platform: Ref['platform'] | undefined,
    repo: string[] = []
  const hostname = url.hostname.toLowerCase()
  if (hostname === 'github.com' && segments.length === 4 && segments[2] === 'pull') {
    platform = 'github'
    repo = segments.slice(0, 2)
  } else if (
    url.protocol === 'https:' &&
    hostname === 'gitee.com' &&
    segments.length === 4 &&
    segments[2] === 'pulls'
  ) {
    platform = 'gitee'
    repo = segments.slice(0, 2)
  } else if (
    hostname !== 'github.com' &&
    hostname !== 'gitee.com' &&
    segments.length === 4 &&
    segments[2] === 'pulls'
  ) {
    platform = 'gitea'
    repo = segments.slice(0, 2)
  } else {
    const marker = segments.lastIndexOf('-')
    if (
      hostname !== 'github.com' &&
      hostname !== 'gitee.com' &&
      marker >= 1 &&
      marker === segments.length - 3 &&
      segments[marker + 1] === 'merge_requests'
    ) {
      platform = 'gitlab'
      repo = segments.slice(0, marker)
    }
  }
  if (!platform || repo.length === 0) return null
  url.search = ''
  url.hash = ''
  url.pathname =
    platform === 'github'
      ? `/${repo.join('/')}/pull/${number}`
      : platform === 'gitee' || platform === 'gitea'
        ? `/${repo.join('/')}/pulls/${number}`
        : `/${repo.join('/')}/-/merge_requests/${number}`
  return {
    platform,
    host: url.host,
    repositoryPath: repo.join('/'),
    number,
    canonicalUrl: url.toString(),
  }
}

function positiveInteger(value: string | undefined): number | null {
  if (!value || !/^[1-9]\d*$/.test(value)) return null
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : null
}

/**
 * 解析 gitUrl 的平台仓库身份：http(s)/ssh/git URL 与 `user@host:path` scp 写法。
 * 带协议的地址先按 URL 解析，SSH 端口属于 host 的一部分；本地路径、file://
 * 与其它协议没有平台仓库身份，返回 null。
 */
export function repoIdentity(gitUrl: string): { host: string; path: string } | null {
  const value = gitUrl.trim()
  let host: string
  let path: string
  if (value.includes('://')) {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      return null
    }
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol)) return null
    host = url.host
    path = url.pathname
  } else {
    const scp = /^[^@/]+@([^:]+):(.+)$/.exec(value)
    if (!scp) return null
    host = scp[1] ?? ''
    path = scp[2] ?? ''
  }
  const repositoryPath = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  if (host === '' || !repositoryPath.includes('/')) return null
  return { host: host.toLowerCase(), path: repositoryPath }
}
