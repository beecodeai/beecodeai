import type { AppStatus } from '@/hooks/use-app-state'

export type NativeBackAction =
  | 'about-parent'
  | 'gate-entry'
  | 'setup-cancel'
  | 'history-back'
  | 'root'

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
  // 关于页的产品父级是帮助中心：有历史就回上一屏（帮助中心），
  // 没有历史（直接打开/重载）也落到帮助中心，不再回「我的」。
  if (pathname === '/about' || pathname === '/version') {
    return canGoBack ? 'history-back' : 'about-parent'
  }
  // 本机控制面是在非 ready 状态被推入的（领取登录页 / 业务页），与 appStatus 无关：
  // 有历史就回上一屏；没有历史（重载后直接落在 /local）交回 gate，而不是最小化 App。
  // 主机版的首屏不走这个路由（gate 直接渲染本机页），它的返回是根屏行为。
  if (pathname === '/local') {
    return canGoBack ? 'history-back' : 'gate-entry'
  }
  // /diagnostics 和 /about 一样在非 ready 时也能进：有历史回上一屏，没有历史交回 gate（登录页）。
  if (pathname === '/diagnostics' && appStatus !== 'ready') {
    return canGoBack ? 'history-back' : 'gate-entry'
  }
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
