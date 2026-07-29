import type { PullRequestLink } from '../schemas/pull-request'
import type { TaskEvent } from '../schemas/task-events'
import { extractAvailablePullRequestLinks } from './pull-request-links'

export type PullRequestLinkExtractor = (content: string) => Promise<PullRequestLink[]>

/**
 * Produces the mobile-only link projection for content events.
 *
 * The caller owns ordering. Promise.all preserves the input order while the
 * default extractor deduplicates in-flight host authentication checks.
 */
export async function enrichTaskEventsForWire(
  events: TaskEvent[],
  extract: PullRequestLinkExtractor = extractAvailablePullRequestLinks,
): Promise<TaskEvent[]> {
  return Promise.all(events.map((event) => enrichTaskEventForWire(event, extract)))
}

export async function enrichTaskEventForWire(
  event: TaskEvent,
  extract: PullRequestLinkExtractor = extractAvailablePullRequestLinks,
): Promise<TaskEvent> {
  if (event.type === 'comment') {
    return { ...event, pull_request_links: await extract(event.content) }
  }
  if (event.type === 'stage_changed' && event.content !== undefined) {
    return { ...event, pull_request_links: await extract(event.content) }
  }
  return event
}
