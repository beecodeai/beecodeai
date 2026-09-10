import type { AppStatus } from '@/hooks/use-app-state'

export type NativeBackAction = 'version-parent' | 'setup-cancel' | 'history-back' | 'root'

interface NativeBackInput {
  pathname: string
  appStatus: AppStatus
  canGoBack: boolean
  setupCanGoBack?: boolean
}

export function resolveNativeBackAction({
  pathname,
  appStatus,
  canGoBack,
  setupCanGoBack = false,
}: NativeBackInput): NativeBackAction {
  if (pathname === '/about' || pathname === '/version') return 'version-parent'
  if (appStatus === 'setup' && setupCanGoBack) return 'setup-cancel'
  if (appStatus !== 'ready' || pathname === '/home') return 'root'
  return canGoBack ? 'history-back' : 'root'
}

export type RootBackAction = 'minimize' | 'exit'

interface RootBackInput {
  lastBackTime: number | null
  now: number
}

interface RootBackResult {
  action: RootBackAction
  lastBackTime: number
}

export function resolveRootBackAction({ lastBackTime, now }: RootBackInput): RootBackResult {
  if (lastBackTime !== null && now - lastBackTime < 2_000) {
    return { action: 'exit', lastBackTime }
  }
  return { action: 'minimize', lastBackTime: now }
}
