import { describe, expect, it } from 'vitest'
import { shouldShowOnboarding } from '@/pages/onboarding/first-run'

describe('shouldShowOnboarding', () => {
  it('shows when loaded, no error, not read-only, no agents', () => {
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: null,
        readOnly: false,
        agentCount: 0,
      }),
    ).toBe(true)
  })

  it('does not show while agents are loading', () => {
    expect(
      shouldShowOnboarding({
        agentsLoaded: false,
        agentsError: null,
        readOnly: false,
        agentCount: 0,
      }),
    ).toBe(false)
  })

  it('does not show on load error', () => {
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: 'boom',
        readOnly: false,
        agentCount: 0,
      }),
    ).toBe(false)
  })

  it('does not show for read-only accounts or when an agent exists', () => {
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: null,
        readOnly: true,
        agentCount: 0,
      }),
    ).toBe(false)
    expect(
      shouldShowOnboarding({
        agentsLoaded: true,
        agentsError: null,
        readOnly: false,
        agentCount: 1,
      }),
    ).toBe(false)
  })
})
