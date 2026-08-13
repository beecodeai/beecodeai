import type { PullRequestLink, TaskEvent } from '@/lib/schemas/task-events.js'

export interface PullRequestProjection {
  state: NonNullable<PullRequestLink['state']>
  lastRefreshedAt: number
}

export type PullRequestProjectionState = Record<string, PullRequestProjection>

export function pullRequestProjectionKey(link: PullRequestLink): string {
  return link.canonicalUrl
}

export function collectPullRequestProjections(
  events: TaskEvent[],
  current: PullRequestProjectionState,
): PullRequestProjectionState {
  let next = current
  for (const event of events) {
    if (!('pull_request_links' in event) || !event.pull_request_links) continue
    for (const link of event.pull_request_links) {
      if (link.state === undefined || link.lastRefreshedAt === undefined) continue
      const key = pullRequestProjectionKey(link)
      if (next[key]?.lastRefreshedAt > link.lastRefreshedAt) continue
      if (next === current) next = { ...current }
      next[key] = { state: link.state, lastRefreshedAt: link.lastRefreshedAt }
    }
  }
  return next
}

export function projectPullRequestLinks(
  links: PullRequestLink[] | undefined,
  projections: PullRequestProjectionState,
): PullRequestLink[] | undefined {
  return links?.map((link) => {
    const { state: _eventState, lastRefreshedAt: _eventRefreshedAt, ...identity } = link
    const projection = projections[pullRequestProjectionKey(link)]
    return projection ? { ...identity, ...projection } : identity
  })
}
