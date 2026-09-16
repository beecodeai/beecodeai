import { describe, expect, it } from 'vitest'
import {
  type CredentialRow,
  hasBlockers,
  type MapEntry,
  planCredentialOwnershipBackfill,
  type RepoRow,
} from '../../scripts/backfill-credential-ownership.js'

const repo = (id: number, overrides: Partial<RepoRow> = {}): RepoRow => ({
  id,
  name: `repo-${id}`,
  repoType: 'git',
  deletedAt: null,
  credentialIds: [],
  ...overrides,
})
const credential = (id: number, repoId: number | null): CredentialRow => ({ id, repoId })
const entry = (credentialId: number, repoId: number | null): MapEntry => ({
  credentialId,
  repoId,
  rule: 'R-USE',
  evidence: 'fixture',
})

describe('planCredentialOwnershipBackfill', () => {
  it('classifies the four classes and derives autoMaterialize from the owner repo list', () => {
    const plan = planCredentialOwnershipBackfill({
      credentials: [
        credential(1, null), // toWrite, in owner list -> true
        credential(2, null), // toWrite, not in owner list -> false
        credential(3, 10), // consistent
        credential(4, 20), // mismatch
        credential(5, null), // uncovered
      ],
      repos: [repo(10, { credentialIds: [1] }), repo(20, { credentialIds: [] })],
      entries: [entry(1, 10), entry(2, 10), entry(3, 10), entry(4, 10)],
    })
    expect(plan.toWrite).toEqual([
      { credentialId: 1, repoId: 10, autoMaterialize: true },
      { credentialId: 2, repoId: 10, autoMaterialize: false },
    ])
    expect(plan.consistent).toEqual([3])
    expect(plan.mismatch).toEqual([{ credentialId: 4, current: 20, mapped: 10 }])
    expect(plan.uncovered).toEqual([5])
    expect(hasBlockers(plan)).toBe(true)
  })

  it('reports missing/deleted/systemTest targets and missing credentials', () => {
    const plan = planCredentialOwnershipBackfill({
      credentials: [credential(1, null)],
      repos: [repo(30, { deletedAt: '1' }), repo(31, { repoType: 'systemTest' })],
      entries: [entry(1, 30), entry(2, 31), entry(3, 999)],
    })
    expect(plan.invalidTarget).toEqual([{ credentialId: 1, repoId: 30, reason: 'deleted' }])
    expect(plan.missingCredential).toEqual([2, 3])
    expect(plan.toWrite).toEqual([])
    expect(hasBlockers(plan)).toBe(true)
  })

  it('reports credentials still materialized by a non-owner repo', () => {
    const plan = planCredentialOwnershipBackfill({
      credentials: [credential(3, 40)],
      repos: [repo(28, { credentialIds: [3] }), repo(40, { credentialIds: [3] })],
      entries: [entry(3, 40)],
    })
    expect(plan.consistent).toEqual([3])
    expect(plan.nonOwnerMaterialized).toEqual([{ credentialId: 3, repoId: 28 }])
    expect(hasBlockers(plan)).toBe(false)
  })

  it('is a no-op plan when every credential already matches the map', () => {
    const plan = planCredentialOwnershipBackfill({
      credentials: [credential(1, 10)],
      repos: [repo(10, { credentialIds: [1] })],
      entries: [entry(1, 10)],
    })
    expect(plan.toWrite).toEqual([])
    expect(plan.consistent).toEqual([1])
    expect(hasBlockers(plan)).toBe(false)
  })
})
