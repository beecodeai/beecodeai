import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import * as lifecycle from '@/features/provisioning/lifecycle'
import { useProvisioningStore } from '@/services/provisioning-store'

afterEach(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  useProvisioningStore.getState().setForeground(true)
  useProvisioningStore.getState().reset()
})

describe('provisioning lifecycle', () => {
  it('marks provisioning as backgrounded before pages can start another request', () => {
    const hook = (lifecycle as unknown as { useProvisioningLifecycle?: () => void })
      .useProvisioningLifecycle
    expect(hook).toBeTypeOf('function')
    renderHook(() => hook?.())

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    act(() => document.dispatchEvent(new Event('visibilitychange')))

    expect(useProvisioningStore.getState().foreground).toBe(false)
  })
})
