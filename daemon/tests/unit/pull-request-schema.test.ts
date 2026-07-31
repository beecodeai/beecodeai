import { describe, expect, it } from 'vitest'
import { PullRequestSnapshotSchema } from '../../src/schemas/wire-outbound/pull-request.js'

const baseSnapshot = {
  title: 'Snapshot',
  state: 'open' as const,
  author: 'code1',
  is_draft: false,
  head: { label: 'feature', sha: 'abc1234' },
  base: { label: 'main' },
  updated_at: 1,
  mergeable: true,
  merge_state: 'mergeable' as const,
  merge_conditions: [] as Array<{
    level: 'success' | 'pending' | 'warning' | 'blocking'
    text: string
  }>,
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
        merge_conditions: [{ level: 'blocking', text: 'blocked' }],
      }).success,
    ).toBe(false)
  })

  it('requires blocked and conflict states to explain their blocking condition', () => {
    expect(
      PullRequestSnapshotSchema.safeParse({
        ...baseSnapshot,
        mergeable: false,
        merge_state: 'blocked',
      }).success,
    ).toBe(false)
  })

  it('requires terminal snapshots to have no conditions or actions', () => {
    expect(
      PullRequestSnapshotSchema.safeParse({
        ...baseSnapshot,
        state: 'merged',
        mergeable: false,
        merge_state: 'terminal',
        merge_conditions: [{ level: 'success', text: 'old result' }],
      }).success,
    ).toBe(false)
  })
})
