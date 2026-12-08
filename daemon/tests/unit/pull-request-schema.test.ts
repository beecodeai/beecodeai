import { describe, expect, it } from 'vitest'
import { PullRequestSnapshotSchema } from '../../src/schemas/wire-outbound/pull-request.js'

const baseSnapshot = {
  title: 'Snapshot',
  body: 'Snapshot body',
  state: 'open' as const,
  author: 'code1',
  isDraft: false,
  head: { label: 'feature', sha: 'abc1234' },
  base: { label: 'main' },
  updatedAt: 1,
  mergeable: true,
  mergeState: 'mergeable' as const,
  mergeConditions: [] as Array<{
    level: 'success' | 'pending' | 'warning' | 'blocking'
    text: string
  }>,
  changeSummary: {
    status: 'available' as const,
    commitCount: 2,
    changedFileCount: 5,
    deletedFileCount: 1,
    addedLineCount: 72,
    deletedLineCount: 9,
    lowerBoundFields: [],
  },
}

describe('PullRequestSnapshotSchema invariants', () => {
  it('requires mergeable to be derived from open + mergeable state', () => {
    expect(PullRequestSnapshotSchema.safeParse({ ...baseSnapshot, mergeable: false }).success).toBe(
      false,
    )
  })

  it('rejects blocking conditions in a mergeable snapshot', () => {
    expect(
      PullRequestSnapshotSchema.safeParse({
        ...baseSnapshot,
        mergeConditions: [{ level: 'blocking', text: 'blocked' }],
      }).success,
    ).toBe(false)
  })

  it('requires blocked and conflict states to explain their blocking condition', () => {
    expect(
      PullRequestSnapshotSchema.safeParse({
        ...baseSnapshot,
        mergeable: false,
        mergeState: 'blocked',
      }).success,
    ).toBe(false)
  })

  it('requires terminal snapshots to have no conditions or actions', () => {
    expect(
      PullRequestSnapshotSchema.safeParse({
        ...baseSnapshot,
        state: 'merged',
        mergeable: false,
        mergeState: 'terminal',
        mergeConditions: [{ level: 'success', text: 'old result' }],
      }).success,
    ).toBe(false)
  })

  it('requires complete non-negative change summary counts', () => {
    expect(
      PullRequestSnapshotSchema.safeParse({
        ...baseSnapshot,
        changeSummary: { ...baseSnapshot.changeSummary, deletedLineCount: -1 },
      }).success,
    ).toBe(false)
  })

  it('accepts a visible unavailable change summary reason', () => {
    expect(
      PullRequestSnapshotSchema.safeParse({
        ...baseSnapshot,
        changeSummary: { status: 'unavailable', reason: 'GitLab API 返回 500' },
      }).success,
    ).toBe(true)
  })
})
