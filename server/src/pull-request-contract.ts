import { z } from 'zod'
import { RpcError } from './rpc.js'

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict()

const mergeCondition = strict({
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
  strict({
    status: z.literal('available'),
    commitCount: z.number().int().nonnegative(),
    changedFileCount: z.number().int().nonnegative(),
    deletedFileCount: z.number().int().nonnegative(),
    addedLineCount: z.number().int().nonnegative(),
    deletedLineCount: z.number().int().nonnegative(),
    lowerBoundFields: z.array(changeSummaryField),
  }),
  strict({ status: z.literal('unavailable'), reason: z.string().trim().min(1) }),
])
const snapshotBase = strict({
  title: z.string().min(1),
  state: z.enum(['open', 'closed', 'merged']),
  author: z.string().nullable(),
  isDraft: z.boolean(),
  head: strict({ label: z.string().min(1), sha: z.string().min(1) }),
  base: strict({ label: z.string().min(1) }),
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
export const pullRequestStatus = strict({
  state: z.enum(['open', 'closed', 'merged']),
  base: strict({ label: z.string().min(1) }),
})
export const mergeResult = strict({
  outcome: z.enum(['merged', 'not_merged']),
  cliSucceeded: z.boolean(),
  cliFailureReason: z
    .enum([
      'not_installed',
      'unauthenticated',
      'timeout',
      'unavailable',
      'rejected',
      'invalid_output',
      'output_overflow',
      'unknown',
    ])
    .nullable(),
  diagnostic: z.string().nullable(),
  snapshot: pullRequestSnapshot,
})
export type Ref = {
  platform: 'github' | 'gitlab' | 'gitee'
  host: string
  repositoryPath: string
  number: number
  canonicalUrl: string
}
export function resolveUrl(raw: string): Ref {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new RpcError('InvalidParams', 'Unsupported pull request URL')
  }
  if (!['http:', 'https:'].includes(url.protocol))
    throw new RpcError('InvalidParams', 'Unsupported pull request URL')
  const segments = url.pathname.split('/').filter(Boolean),
    number = Number(segments.at(-1))
  if (!Number.isSafeInteger(number) || number <= 0)
    throw new RpcError('InvalidParams', 'Unsupported pull request URL')
  let platform: Ref['platform'] | undefined,
    repo: string[] = []
  if (
    url.hostname.toLowerCase() === 'github.com' &&
    segments.length === 4 &&
    segments[2] === 'pull'
  ) {
    platform = 'github'
    repo = segments.slice(0, 2)
  } else if (
    url.protocol === 'https:' &&
    url.hostname.toLowerCase() === 'gitee.com' &&
    segments.length === 4 &&
    segments[2] === 'pulls'
  ) {
    platform = 'gitee'
    repo = segments.slice(0, 2)
  } else {
    const marker = segments.lastIndexOf('-')
    if (
      url.hostname.toLowerCase() !== 'github.com' &&
      marker >= 1 &&
      marker === segments.length - 3 &&
      segments[marker + 1] === 'merge_requests'
    ) {
      platform = 'gitlab'
      repo = segments.slice(0, marker)
    }
  }
  if (!platform || repo.length === 0)
    throw new RpcError('InvalidParams', 'Unsupported pull request URL')
  url.search = ''
  url.hash = ''
  url.pathname =
    platform === 'github'
      ? `/${repo.join('/')}/pull/${number}`
      : platform === 'gitee'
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
export function repoIdentity(gitUrl: string): { host: string; path: string } | null {
  const scp = gitUrl.match(/^[^@]+@([^:]+):(.+)$/)
  let host: string, path: string
  if (scp) {
    host = scp[1] as string
    path = scp[2] as string
  } else
    try {
      const u = new URL(gitUrl)
      host = u.host
      path = u.pathname
    } catch {
      return null
    }
  return { host: host.toLowerCase(), path: path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '') }
}
