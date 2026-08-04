import { inArray } from 'drizzle-orm'
import type { PullRequestSnapshot } from '../services/pull-request-adapter-types'
import type { ResolvedPullRequestUrl } from '../services/pull-request-links'
import type { DrizzleDb } from './database'
import { pullRequests } from './schema'

export interface PullRequestRecord {
  id: number
  canonical_url: string
  platform: ResolvedPullRequestUrl['platform']
  host: string
  repository_path: string
  number: number
  title: string
  state: PullRequestSnapshot['state']
  author: string | null
  is_draft: boolean
  head_label: string
  base_label: string
  merge_state: PullRequestSnapshot['merge_state']
  platform_updated_at: number
  created_at: number
  last_refreshed_at: number
}

type PullRequestDbRow = typeof pullRequests.$inferSelect

export function upsertPullRequestSnapshot(
  db: DrizzleDb,
  ref: ResolvedPullRequestUrl,
  snapshot: PullRequestSnapshot,
  refreshedAt: number,
): PullRequestRecord {
  const mutableValues = {
    platform: ref.platform,
    host: ref.host,
    repositoryPath: ref.repository_path,
    number: ref.number,
    title: snapshot.title,
    state: snapshot.state,
    author: snapshot.author,
    isDraft: snapshot.is_draft,
    headLabel: snapshot.head.label,
    baseLabel: snapshot.base.label,
    mergeState: snapshot.merge_state,
    platformUpdatedAt: snapshot.updated_at,
    lastRefreshedAt: refreshedAt,
  }
  const row = db
    .insert(pullRequests)
    .values({
      canonicalUrl: ref.canonical_url,
      ...mutableValues,
      createdAt: refreshedAt,
    })
    .onConflictDoUpdate({
      target: pullRequests.canonicalUrl,
      set: mutableValues,
    })
    .returning()
    .get()
  return toPullRequestRecord(row)
}

export function listPullRequestsByCanonicalUrls(
  db: DrizzleDb,
  canonicalUrls: string[],
): PullRequestRecord[] {
  if (canonicalUrls.length === 0) return []
  return db
    .select()
    .from(pullRequests)
    .where(inArray(pullRequests.canonicalUrl, canonicalUrls))
    .all()
    .map(toPullRequestRecord)
}

function toPullRequestRecord(row: PullRequestDbRow): PullRequestRecord {
  return {
    id: row.id,
    canonical_url: row.canonicalUrl,
    platform: row.platform as PullRequestRecord['platform'],
    host: row.host,
    repository_path: row.repositoryPath,
    number: row.number,
    title: row.title,
    state: row.state as PullRequestRecord['state'],
    author: row.author,
    is_draft: row.isDraft,
    head_label: row.headLabel,
    base_label: row.baseLabel,
    merge_state: row.mergeState as PullRequestRecord['merge_state'],
    platform_updated_at: row.platformUpdatedAt,
    created_at: row.createdAt,
    last_refreshed_at: row.lastRefreshedAt,
  }
}
