import { getDatabase } from '../db/database'
import { listPullRequestsByCanonicalUrls } from '../db/pull-requests'
import type { PullRequestLink } from '../schemas/pull-request'
import type { TaskEvent } from '../schemas/task-events'
import { extractAvailablePullRequestLinks } from './pull-request-links'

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
    ...new Set(extracted.flatMap(({ links }) => links.map((link) => link.canonical_url))),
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

export function hasCommentContent(
  event: TaskEvent,
): event is TaskEvent & { content: string; pull_request_links?: PullRequestLink[] } {
  return 'content' in event && typeof event.content === 'string' && event.content.trim().length > 0
}

async function extractContentLinks(
  event: TaskEvent,
  extract: PullRequestLinkExtractor,
): Promise<{ event: TaskEvent; links: PullRequestLink[] }> {
  return { event, links: hasCommentContent(event) ? await extract(event.content) : [] }
}

function withContentLinks(
  event: TaskEvent,
  links: PullRequestLink[],
  records: Map<string, ReturnType<PullRequestRecordLookup>[number]>,
): TaskEvent {
  if (!hasCommentContent(event)) return event
  return {
    ...event,
    pull_request_links: links.map((link) => {
      const record = records.get(link.canonical_url)
      return record
        ? { ...link, state: record.state, last_refreshed_at: record.last_refreshed_at }
        : link
    }),
  } as TaskEvent
}

function defaultLookup(canonicalUrls: string[]) {
  return listPullRequestsByCanonicalUrls(getDatabase(), canonicalUrls)
}
