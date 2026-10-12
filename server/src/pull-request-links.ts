import { inArray } from 'drizzle-orm'
import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import type { ServerOrm } from './db/database.js'
import { pullRequests } from './db/schema.js'
import { type Ref, resolvePullRequestUrl } from './pull-request-contract.js'

export interface PullRequestLink extends Ref {
  href: string
  state?: string
  lastRefreshedAt?: number
}
function visit(node: Nodes, callback: (node: Nodes) => void): void {
  callback(node)
  if ('children' in node) for (const child of node.children) visit(child, callback)
}
export function extractPullRequestLinks(content: string): PullRequestLink[] {
  const links: PullRequestLink[] = []
  visit(fromMarkdown(content), (node) => {
    if (node.type !== 'link') return
    const raw = content.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0)
    if (!raw.startsWith('[')) return
    const ref = resolvePullRequestUrl(node.url)
    if (ref) links.push({ href: node.url, ...ref })
  })
  return links
}
export async function enrichPullRequestLinks(
  db: ServerOrm,
  rows: Array<Record<string, unknown>>,
  contentField = 'content',
): Promise<Array<Record<string, unknown>>> {
  const extracted = rows.map((row) => {
    const content = row[contentField]
    return {
      row,
      links: typeof content === 'string' ? extractPullRequestLinks(content) : [],
    }
  })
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
