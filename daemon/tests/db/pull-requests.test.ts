import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  listPullRequestsByCanonicalUrls,
  upsertPullRequestSnapshot,
} from '../../src/db/pull-requests.js'
import * as schema from '../../src/db/schema.js'
import type { PullRequestSnapshot } from '../../src/services/pull-request-adapter-types.js'
import { resolvePullRequestUrl } from '../../src/services/pull-request-links.js'

const MIGRATIONS_DIR = join(process.cwd(), 'drizzle')

const firstSnapshot: PullRequestSnapshot = {
  title: 'Ship status labels',
  state: 'open',
  author: 'octocat',
  is_draft: true,
  head: { label: 'feat/status', sha: 'abc123' },
  base: { label: 'main' },
  updated_at: 100,
  mergeable: false,
  merge_state: 'blocked',
  merge_conditions: [{ level: 'blocking', text: '草稿不能合并' }],
}

describe('pull request records', () => {
  let sqlite: Database.Database
  let db: ReturnType<typeof drizzle<typeof schema>>

  beforeEach(() => {
    sqlite = new Database(':memory:')
    db = drizzle({ client: sqlite, schema })
    migrate(db, { migrationsFolder: MIGRATIONS_DIR })
  })

  it('stores normalized identity and the selected snapshot fields', () => {
    const ref = resolvePullRequestUrl('https://github.com/acme/app/pull/42?tab=checks#top')
    expect(ref).not.toBeNull()

    const record = upsertPullRequestSnapshot(db, ref!, firstSnapshot, 1_000)

    expect(record).toEqual({
      id: expect.any(Number),
      canonical_url: 'https://github.com/acme/app/pull/42',
      platform: 'github',
      host: 'github.com',
      repository_path: 'acme/app',
      number: 42,
      title: 'Ship status labels',
      state: 'open',
      author: 'octocat',
      is_draft: true,
      head_label: 'feat/status',
      base_label: 'main',
      merge_state: 'blocked',
      platform_updated_at: 100,
      created_at: 1_000,
      last_refreshed_at: 1_000,
    })
  })

  it('refreshes mutable data while preserving local identity and creation time', () => {
    const ref = resolvePullRequestUrl('https://github.com/acme/app/pull/42')!
    const first = upsertPullRequestSnapshot(db, ref, firstSnapshot, 1_000)

    const refreshed = upsertPullRequestSnapshot(
      db,
      ref,
      {
        ...firstSnapshot,
        title: 'Shipped status labels',
        state: 'merged',
        is_draft: false,
        updated_at: 200,
        mergeable: false,
        merge_state: 'terminal',
        merge_conditions: [],
      },
      2_000,
    )

    expect(refreshed).toMatchObject({
      id: first.id,
      title: 'Shipped status labels',
      state: 'merged',
      is_draft: false,
      merge_state: 'terminal',
      platform_updated_at: 200,
      created_at: 1_000,
      last_refreshed_at: 2_000,
    })
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM pull_requests').get()).toEqual({
      count: 1,
    })
  })

  it('returns only requested canonical URLs and handles an empty request', () => {
    const firstRef = resolvePullRequestUrl('https://github.com/acme/app/pull/42')!
    const secondRef = resolvePullRequestUrl('https://github.com/acme/app/pull/43')!
    upsertPullRequestSnapshot(db, firstRef, firstSnapshot, 1_000)
    upsertPullRequestSnapshot(db, secondRef, { ...firstSnapshot, state: 'closed' }, 2_000)

    expect(listPullRequestsByCanonicalUrls(db, [secondRef.canonical_url])).toEqual([
      expect.objectContaining({ canonical_url: secondRef.canonical_url, state: 'closed' }),
    ])
    expect(listPullRequestsByCanonicalUrls(db, [])).toEqual([])
  })
})
