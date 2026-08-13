import type Database from 'better-sqlite3'
import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'

export interface PullRequestLink {
  href: string
  canonical_url: string
  platform: 'github' | 'gitlab' | 'gitee'
  host: string
  repository_path: string
  number: number
  state?: string
  last_refreshed_at?: number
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
    canonical_url: canonical.toString(),
    platform,
    host: canonical.host,
    repository_path: repository.join('/'),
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
export function enrichPullRequestLinks(
  db: Database.Database,
  rows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const extracted = rows.map((row) => ({
    row,
    links: typeof row.content === 'string' ? extractPullRequestLinks(row.content) : [],
  }))
  const urls = [
    ...new Set(extracted.flatMap((entry) => entry.links.map((link) => link.canonical_url))),
  ]
  const snapshots = new Map<string, { state: string; last_refreshed_at: number }>()
  if (urls.length) {
    const placeholders = urls.map(() => '?').join(',')
    for (const record of db
      .prepare(
        `SELECT canonical_url,state,last_refreshed_at FROM pull_requests WHERE canonical_url IN (${placeholders})`,
      )
      .all(...urls) as Array<{ canonical_url: string; state: string; last_refreshed_at: number }>)
      snapshots.set(record.canonical_url, record)
  }
  return extracted.map(({ row, links }) => ({
    ...row,
    ...(links.length
      ? {
          pull_request_links: links.map((link) => {
            const snapshot = snapshots.get(link.canonical_url)
            return snapshot ? { ...link, ...snapshot } : link
          }),
        }
      : {}),
  }))
}
