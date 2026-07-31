import { useEffect } from 'react'
import { useProvisioningStore } from '@/services/provisioning-store'
import { isCapacitor } from '@/utils/platform'

/** Keeps the in-memory provisioning session foreground-only across route changes. */
export function useProvisioningLifecycle(): void {
  useEffect(() => {
    const updateFromDocument = () =>
      useProvisioningStore.getState().setForeground(document.visibilityState === 'visible')
    updateFromDocument()
    document.addEventListener('visibilitychange', updateFromDocument)

    let disposed = false
    let listener: { remove: () => Promise<void> } | undefined
    if (isCapacitor()) {
      void import('@capacitor/app')
        .then(({ App }) =>
          App.addListener('appStateChange', ({ isActive }) =>
            useProvisioningStore.getState().setForeground(isActive),
          ),
        )
        .then((handle) => {
          if (disposed) void handle.remove().catch(() => undefined)
          else listener = handle
        })
        .catch(() => undefined)
    }

    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', updateFromDocument)
      if (listener) void listener.remove().catch(() => undefined)
    }
  }, [])
}
