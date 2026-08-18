import { inArray } from 'drizzle-orm'
import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import type { ServerOrm } from './db/database.js'
import { pullRequests } from './db/schema.js'

export interface PullRequestLink {
  href: string
  canonicalUrl: string
  platform: 'github' | 'gitlab' | 'gitee'
  host: string
  repositoryPath: string
  number: number
  state?: string
  lastRefreshedAt?: number
}
function visit(node: Nodes, callback: (node: Nodes) => void): void {
  callback(node)
  if ('children' in node) for (const child of node.children) visit(child, callback)
}
export function resolvePullRequestLink(href: string): PullRequestLink | null {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null
  const parts = url.pathname.split('/').filter(Boolean)
  const number = Number(parts.at(-1))
  if (!Number.isSafeInteger(number) || number <= 0) return null
  let platform: PullRequestLink['platform'] | null = null
  let repository: string[] = []
  if (url.hostname.toLowerCase() === 'github.com' && parts.length === 4 && parts[2] === 'pull') {
    platform = 'github'
    repository = parts.slice(0, 2)
  } else if (
    url.protocol === 'https:' &&
    url.hostname.toLowerCase() === 'gitee.com' &&
    parts.length === 4 &&
    parts[2] === 'pulls'
  ) {
    platform = 'gitee'
    repository = parts.slice(0, 2)
  } else {
    const marker = parts.lastIndexOf('-')
    if (
      url.hostname.toLowerCase() !== 'github.com' &&
      marker >= 1 &&
      marker === parts.length - 3 &&
      parts[marker + 1] === 'merge_requests'
    ) {
      platform = 'gitlab'
      repository = parts.slice(0, marker)
    }
  }
  if (!platform || repository.length === 0) return null
  const canonical = new URL(url)
  canonical.search = ''
  canonical.hash = ''
  canonical.pathname =
    platform === 'github'
      ? `/${repository.join('/')}/pull/${number}`
      : platform === 'gitee'
        ? `/${repository.join('/')}/pulls/${number}`
        : `/${repository.join('/')}/-/merge_requests/${number}`
  return {
    href,
    canonicalUrl: canonical.toString(),
    platform,
    host: canonical.host,
    repositoryPath: repository.join('/'),
    number,
  }
}
export function extractPullRequestLinks(content: string): PullRequestLink[] {
  const links: PullRequestLink[] = []
  visit(fromMarkdown(content), (node) => {
    if (node.type !== 'link') return
    const raw = content.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0)
    if (!raw.startsWith('[')) return
    const link = resolvePullRequestLink(node.url)
    if (link) links.push(link)
  })
  return links
}
export async function enrichPullRequestLinks(
  db: ServerOrm,
  rows: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  const extracted = rows.map((row) => ({
    row,
    links: typeof row.content === 'string' ? extractPullRequestLinks(row.content) : [],
  }))
  const urls = [
    ...new Set(extracted.flatMap((entry) => entry.links.map((link) => link.canonicalUrl))),
  ]
  const snapshots = new Map<string, { state: string; lastRefreshedAt: number }>()
  if (urls.length) {
    const records = await db
      .select({
        canonicalUrl: pullRequests.canonicalUrl,
        state: pullRequests.state,
        lastRefreshedAt: pullRequests.lastRefreshedAt,
      })
      .from(pullRequests)
      .where(inArray(pullRequests.canonicalUrl, urls))
    for (const record of records) snapshots.set(record.canonicalUrl, record)
  }
  return extracted.map(({ row, links }) => ({
    ...row,
    ...(links.length
      ? {
          pullRequestLinks: links.map((link) => {
            const snapshot = snapshots.get(link.canonicalUrl)
            return snapshot ? { ...link, ...snapshot } : link
          }),
        }
      : {}),
  }))
}
