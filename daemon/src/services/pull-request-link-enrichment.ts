import { getDatabase } from '../db/database'
import { listPullRequestsByCanonicalUrls } from '../db/pull-requests'
import type { PullRequestLink } from '../schemas/pull-request'
import type { TaskEvent } from '../schemas/task-events'
import { extractAvailablePullRequestLinks, resolvePullRequestUrl } from './pull-request-links'

export type PullRequestLinkExtractor = (content: string) => Promise<PullRequestLink[]>
export type PullRequestRecordLookup = (canonicalUrls: string[]) => Array<{
  canonical_url: string
  state: 'open' | 'closed' | 'merged'
  last_refreshed_at: number
}>

/**
 * Produces the mobile-only link projection for content events.
 *
 * The caller owns ordering. Promise.all preserves the input order while the
 * default extractor deduplicates in-flight host authentication checks.
 */
export async function enrichTaskEventsForWire(
  events: TaskEvent[],
  extract: PullRequestLinkExtractor = extractAvailablePullRequestLinks,
  lookup: PullRequestRecordLookup = defaultLookup,
): Promise<TaskEvent[]> {
  const extracted = await Promise.all(events.map((event) => extractContentLinks(event, extract)))
  const canonicalUrls = [
    ...new Set(
      extracted.flatMap(({ links }) =>
        links.flatMap((link) => {
          const ref = resolvePullRequestUrl(link.href)
          return ref ? [ref.canonical_url] : []
        }),
      ),
    ),
  ]
  const records = new Map(
    (canonicalUrls.length === 0 ? [] : lookup(canonicalUrls)).map(
      (record) => [record.canonical_url, record] as const,
    ),
  )
  return extracted.map(({ event, links }) => withContentLinks(event, links, records))
}

export async function enrichTaskEventForWire(
  event: TaskEvent,
  extract: PullRequestLinkExtractor = extractAvailablePullRequestLinks,
  lookup: PullRequestRecordLookup = defaultLookup,
): Promise<TaskEvent> {
  const [result] = await enrichTaskEventsForWire([event], extract, lookup)
  return result
}

async function extractContentLinks(
  event: TaskEvent,
  extract: PullRequestLinkExtractor,
): Promise<{ event: TaskEvent; links: PullRequestLink[] }> {
  if (event.type === 'comment') return { event, links: await extract(event.content) }
  if (event.type === 'stage_changed' && event.content !== undefined) {
    return { event, links: await extract(event.content) }
  }
  return { event, links: [] }
}

function withContentLinks(
  event: TaskEvent,
  links: PullRequestLink[],
  records: Map<string, ReturnType<PullRequestRecordLookup>[number]>,
): TaskEvent {
  if (
    event.type !== 'comment' &&
    !(event.type === 'stage_changed' && event.content !== undefined)
  ) {
    return event
  }
  return {
    ...event,
    pull_request_links: links.map((link) => {
      const canonicalUrl = resolvePullRequestUrl(link.href)?.canonical_url
      const record = canonicalUrl ? records.get(canonicalUrl) : undefined
      return record
        ? { ...link, state: record.state, last_refreshed_at: record.last_refreshed_at }
        : link
    }),
  }
}

function defaultLookup(canonicalUrls: string[]) {
  return listPullRequestsByCanonicalUrls(getDatabase(), canonicalUrls)
}
