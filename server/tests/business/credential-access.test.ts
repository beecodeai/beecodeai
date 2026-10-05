import { describe, expect, it } from 'vitest'
import { type CredentialAccessFacts, judgeCredentialAccess } from '../../src/credential-access.js'

function facts(patch: Partial<CredentialAccessFacts> = {}): CredentialAccessFacts {
  return {
    declared: true,
    taskId: 1,
    taskRepoId: 1,
    personalOwner: { kind: 'session', computerOwnerId: 1 },
    ownerRepoLive: true,
    sharedToTaskRepo: true,
    ownerUserActive: true,
    ...patch,
  }
}

describe('judgeCredentialAccess', () => {
  it('task credential requires declaration and same task', () => {
    const row = { taskId: 1, repoId: null, ownerUserId: null }
    expect(judgeCredentialAccess(row, facts())).toEqual({
      kind: 'task',
      usable: true,
      reason: null,
    })
    expect(judgeCredentialAccess(row, facts({ declared: false }))).toEqual({
      kind: 'task',
      usable: false,
      reason: 'not_declared',
    })
    expect(judgeCredentialAccess({ taskId: 2, repoId: null, ownerUserId: null }, facts())).toEqual({
      kind: 'task',
      usable: false,
      reason: 'task_mismatch',
    })
  })

  it('personal credential (session) requires declaration, computer owner match and active owner', () => {
    const row = { taskId: null, repoId: null, ownerUserId: 1 }
    expect(judgeCredentialAccess(row, facts())).toEqual({
      kind: 'personal',
      usable: true,
      reason: null,
    })
    expect(judgeCredentialAccess(row, facts({ declared: false }))).toEqual({
      kind: 'personal',
      usable: false,
      reason: 'not_declared',
    })
    expect(
      judgeCredentialAccess(row, facts({ personalOwner: { kind: 'session', computerOwnerId: 2 } })),
    ).toEqual({ kind: 'personal', usable: false, reason: 'personal_owner_mismatch' })
    expect(
      judgeCredentialAccess(
        row,
        facts({ personalOwner: { kind: 'session', computerOwnerId: null } }),
      ),
    ).toEqual({ kind: 'personal', usable: false, reason: 'personal_owner_mismatch' })
    expect(judgeCredentialAccess(row, facts({ ownerUserActive: false }))).toEqual({
      kind: 'personal',
      usable: false,
      reason: 'personal_owner_disabled',
    })
  })

  it('personal credential (display) ignores computer owner but still requires active owner', () => {
    const row = { taskId: null, repoId: null, ownerUserId: 1 }
    expect(judgeCredentialAccess(row, facts({ personalOwner: { kind: 'display' } }))).toEqual({
      kind: 'personal',
      usable: true,
      reason: null,
    })
    expect(
      judgeCredentialAccess(
        row,
        facts({ personalOwner: { kind: 'display' }, ownerUserActive: false }),
      ),
    ).toEqual({ kind: 'personal', usable: false, reason: 'personal_owner_disabled' })
  })

  it('repo credential requires declaration, live owner repo and share/owner repo', () => {
    const row = { taskId: null, repoId: 2, ownerUserId: null }
    expect(judgeCredentialAccess(row, facts())).toEqual({
      kind: 'repo',
      usable: true,
      reason: null,
    })
    expect(judgeCredentialAccess(row, facts({ declared: false }))).toEqual({
      kind: 'repo',
      usable: false,
      reason: 'not_declared',
    })
    expect(judgeCredentialAccess(row, facts({ ownerRepoLive: false }))).toEqual({
      kind: 'repo',
      usable: false,
      reason: 'owner_repo_frozen',
    })
    expect(judgeCredentialAccess(row, facts({ sharedToTaskRepo: false }))).toEqual({
      kind: 'repo',
      usable: false,
      reason: 'not_shared',
    })
    // owner 库就是本任务库：没有共享行也可用
    expect(
      judgeCredentialAccess(
        { taskId: null, repoId: 1, ownerUserId: null },
        facts({ sharedToTaskRepo: false }),
      ),
    ).toEqual({ kind: 'repo', usable: true, reason: null })
  })
})
