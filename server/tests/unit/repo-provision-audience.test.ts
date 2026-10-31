import { describe, expect, it } from 'vitest'
import { audienceForServerMethod } from '../../src/route-audience.js'

describe('repo/provision audience', () => {
  it('is human-only (retry is a user action)', () => {
    expect(audienceForServerMethod('repo/provision')).toBe('human')
  })

  it('Gitea team access methods are human-only', () => {
    expect(audienceForServerMethod('team/giteaAccess')).toBe('human')
    expect(audienceForServerMethod('team/syncGiteaAccess')).toBe('human')
    expect(audienceForServerMethod('gitea/syncSelf')).toBe('human')
  })

  it('task pin/watch preferences accept Agent credentials', () => {
    expect(audienceForServerMethod('task/setPinned')).toBe('human-or-agent')
    expect(audienceForServerMethod('task/setWatching')).toBe('human-or-agent')
  })
})
