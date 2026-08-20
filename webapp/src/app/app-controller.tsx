import { createContext, type ReactNode, useContext } from 'react'
import { useProvisioningLifecycle } from '@/features/provisioning/lifecycle'
import { type AppState, useAppState } from '@/hooks/use-app-state'

const AppRuntimeContext = createContext<AppState | null>(null)

interface AppControllerProps {
  children: ReactNode
}

export function AppController({ children }: AppControllerProps) {
  const runtime = useAppState()
  useProvisioningLifecycle()
  return <AppRuntimeContext.Provider value={runtime}>{children}</AppRuntimeContext.Provider>
}

export function useAppRuntime(): AppState {
  const runtime = useContext(AppRuntimeContext)
  if (!runtime) throw new Error('useAppRuntime must be used inside AppController')
  return runtime
}
