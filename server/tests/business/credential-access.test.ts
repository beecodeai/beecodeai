import { describe, expect, it } from 'vitest'
import { type CredentialAccessFacts, judgeCredentialAccess } from '../../src/credential-access.js'

function facts(patch: Partial<CredentialAccessFacts> = {}): CredentialAccessFacts {
  return {
    declared: true,
    taskId: 1,
    taskOpen: true,
    teamDeleted: false,
    ownerUserActive: true,
    deleted: false,
    ...patch,
  }
}

describe('judgeCredentialAccess', () => {
  it('task credential requires declaration, open task and same task', () => {
    const row = { taskId: 1, teamId: null, ownerUserId: null }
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
    expect(judgeCredentialAccess(row, facts({ taskOpen: false }))).toEqual({
      kind: 'task',
      usable: false,
      reason: 'task_closed',
    })
    expect(judgeCredentialAccess({ taskId: 2, teamId: null, ownerUserId: null }, facts())).toEqual({
      kind: 'task',
      usable: false,
      reason: 'task_mismatch',
    })
  })

  it('personal credential requires declaration and active owner; no machine condition', () => {
    const row = { taskId: null, teamId: null, ownerUserId: 1 }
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
    expect(judgeCredentialAccess(row, facts({ ownerUserActive: false }))).toEqual({
      kind: 'personal',
      usable: false,
      reason: 'owner_disabled',
    })
  })

  it('team credential requires declaration, live team and open task', () => {
    const row = { taskId: null, teamId: 2, ownerUserId: null }
    expect(judgeCredentialAccess(row, facts())).toEqual({
      kind: 'team',
      usable: true,
      reason: null,
    })
    expect(judgeCredentialAccess(row, facts({ declared: false }))).toEqual({
      kind: 'team',
      usable: false,
      reason: 'not_declared',
    })
    expect(judgeCredentialAccess(row, facts({ teamDeleted: true }))).toEqual({
      kind: 'team',
      usable: false,
      reason: 'team_deleted',
    })
    expect(judgeCredentialAccess(row, facts({ taskOpen: false }))).toEqual({
      kind: 'team',
      usable: false,
      reason: 'task_closed',
    })
  })

  it('deleted credential is never usable, even if declared', () => {
    const row = { taskId: null, teamId: 2, ownerUserId: null }
    expect(judgeCredentialAccess(row, facts({ deleted: true }))).toEqual({
      kind: 'team',
      usable: false,
      reason: 'credential_deleted',
    })
  })
})
