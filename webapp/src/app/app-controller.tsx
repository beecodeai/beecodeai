import { createContext, type ReactNode, useContext } from 'react'
import { type AppState, useAppState } from '@/hooks/use-app-state'

const AppRuntimeContext = createContext<AppState | null>(null)

interface AppControllerProps {
  children: ReactNode
}

export function AppController({ children }: AppControllerProps) {
  const runtime = useAppState()
  return <AppRuntimeContext.Provider value={runtime}>{children}</AppRuntimeContext.Provider>
}

export function useAppRuntime(): AppState {
  const runtime = useContext(AppRuntimeContext)
  if (!runtime) throw new Error('useAppRuntime must be used inside AppController')
  return runtime
}

/** 组件在 AppController 之外渲染时返回 null，不抛错（单测/独立预览用）。 */
export function useOptionalAppRuntime(): AppState | null {
  return useContext(AppRuntimeContext)
}
