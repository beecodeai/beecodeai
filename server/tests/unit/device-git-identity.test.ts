import { describe, expect, it } from 'vitest'
import { gitIdentityForComputerOwner } from '../../src/device-git-identity.js'

describe('device owner git identity projection', () => {
  it('returns no fields when the computer owner row is missing', () => {
    expect(gitIdentityForComputerOwner(undefined)).toEqual({})
    expect(gitIdentityForComputerOwner(null)).toEqual({})
  })

  it('uses displayName and accountToEmail, same as the Gitea flow', () => {
    expect(
      gitIdentityForComputerOwner({ displayName: 'Device Owner', account: 'owner@example.test' }),
    ).toEqual({ gitUserName: 'Device Owner', gitUserEmail: 'owner@example.test' })
    expect(gitIdentityForComputerOwner({ displayName: '管理员', account: 'admin' })).toEqual({
      gitUserName: '管理员',
      gitUserEmail: 'admin@beecodeai.local',
    })
  })
})
