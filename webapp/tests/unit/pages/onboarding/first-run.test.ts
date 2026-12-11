import { describe, expect, it } from 'vitest'
import { shouldShowOnboarding } from '@/pages/onboarding/first-run'

describe('shouldShowOnboarding', () => {
  it('shows when loaded, no error, not read-only, no agents', () => {
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: null,
        providersLoaded: true,
        providersError: null,
        readOnly: false,
        agentCount: 0,
        providerCount: 0,
      }),
    ).toBe(true)
  })

  it('does not show while agents are loading', () => {
    expect(
      shouldShowOnboarding({
        agentsLoaded: false,
        agentsError: null,
        providersLoaded: true,
        providersError: null,
        readOnly: false,
        agentCount: 0,
        providerCount: 0,
      }),
    ).toBe(false)
  })

  it('does not show on load error', () => {
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: 'boom',
        providersLoaded: true,
        providersError: null,
        readOnly: false,
        agentCount: 0,
        providerCount: 0,
      }),
    ).toBe(false)
  })

  it('does not show for read-only accounts or when an agent exists', () => {
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: null,
        providersLoaded: true,
        providersError: null,
        readOnly: true,
        agentCount: 0,
        providerCount: 0,
      }),
    ).toBe(false)
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: null,
        providersLoaded: true,
        providersError: null,
        readOnly: false,
        agentCount: 1,
        providerCount: 0,
      }),
    ).toBe(false)
  })

  it('does not show when providers are still loading, errored, or already exist', () => {
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: null,
        providersLoaded: false,
        providersError: null,
        readOnly: false,
        agentCount: 0,
        providerCount: 0,
      }),
    ).toBe(false)
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: null,
        providersLoaded: true,
        providersError: 'boom',
        readOnly: false,
        agentCount: 0,
        providerCount: 0,
      }),
    ).toBe(false)
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: null,
        providersLoaded: true,
        providersError: null,
        readOnly: false,
        agentCount: 0,
        providerCount: 1,
      }),
    ).toBe(false)
  })
})
