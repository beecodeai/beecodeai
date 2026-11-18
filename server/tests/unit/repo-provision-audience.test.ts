import { describe, expect, it } from 'vitest'
import { audienceOf } from '../../src/method-policy.js'

describe('repo/provision audience', () => {
  it('is human-only (retry is a user action)', () => {
    expect(audienceOf('repo/provision')).toBe('human')
  })

  it('Gitea team access methods are human-only', () => {
    expect(audienceOf('team/giteaAccess')).toBe('human')
    expect(audienceOf('team/syncGiteaAccess')).toBe('human')
    expect(audienceOf('gitea/syncSelf')).toBe('human')
  })

  it('task pin/watch preferences accept Agent credentials', () => {
    expect(audienceOf('task/setPinned')).toBe('human-or-agent')
    expect(audienceOf('task/setWatching')).toBe('human-or-agent')
  })
})
