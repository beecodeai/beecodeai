import { beforeEach, describe, expect, it } from 'vitest'
import { subscriptionRegistry } from '@/services/subscription-registry.js'

beforeEach(() => subscriptionRegistry.clear())

describe('Session Message subscription registry', () => {
  it('tracks only the independent Session Message relay', () => {
    subscriptionRegistry.registerSession('session-1')
    expect(subscriptionRegistry.hasSession('session-1')).toBe(true)
    expect(subscriptionRegistry.getSessionSubscriptions()).toEqual(['session-1'])
    subscriptionRegistry.unregisterSession('session-1')
    expect(subscriptionRegistry.getSessionSubscriptions()).toEqual([])
  })
})
