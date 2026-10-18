import { useEffect } from 'react'
import { Outlet, useLocation, useNavigate, useSearchParams } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { AppNav, type AppNavKey } from '@/components/app-nav'
import { confirmLeaveIfDirty } from '@/navigation/unsaved-guard'

const LAST_ROUTE_KEY = 'beecodeai.desktop.last-route'

/** 桌面 MemoryRouter 的初始入口：持久化的最后路由（刷新/reload 恢复到原路由）。 */
export function readDesktopInitialRoute(): string {
  // 仅 GUI harness（devtools 构建）由 Tauri 注入，直接落到指定路由便于真机截图；生产不注入。
  const injected = (globalThis as { __BEECODEAI_INITIAL_ROUTE__?: unknown })
    .__BEECODEAI_INITIAL_ROUTE__
  if (typeof injected === 'string' && injected.startsWith('/') && injected !== '/version') {
    return injected
  }
  try {
    const stored = localStorage.getItem(LAST_ROUTE_KEY)
    if (stored && stored.startsWith('/') && stored !== '/version') return stored
  } catch {
    // localStorage 不可用时退回首页
  }
  return '/home'
}

function isHomePath(pathname: string): boolean {
  return pathname === '/home' || pathname.startsWith('/home/')
}

/**
 * 桌面壳：唯一 AppNav + 内容区 Outlet。
 *
 * SetupScreen / 登录 / 业务页都由 AppRoutes 的嵌套路由放进 Outlet；
 * gate 态（status !== 'ready'）任务/我的置灰，本机保持可点。
 */
export function DesktopShell() {
  const navigate = useNavigate()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const { status } = useAppRuntime()
  const isHomePage = location.pathname === '/home'
  const onDesktopRoute =
    location.pathname === '/desktop' || location.pathname.startsWith('/desktop/')
  const active: AppNavKey = onDesktopRoute
    ? 'desktop'
    : searchParams.get('tab') === 'profile' || !isHomePath(location.pathname)
      ? 'profile'
      : 'tasks'

  useEffect(() => {
    try {
      localStorage.setItem(LAST_ROUTE_KEY, location.pathname + location.search)
    } catch {
      // 忽略持久化失败
    }
  }, [location.pathname, location.search])

  const select = async (key: AppNavKey) => {
    if (!(await confirmLeaveIfDirty())) return
    if (key === 'desktop') {
      navigate('/desktop')
      return
    }
    if (!isHomePage) {
      navigate(key === 'tasks' ? '/home' : '/home?tab=profile')
      return
    }
    setSearchParams(key === 'tasks' ? {} : { tab: 'profile' }, { replace: true })
  }

  return (
    <div className="flex h-full min-h-0">
      <AppNav
        active={active}
        onSelect={(key) => {
          void select(key)
        }}
        disabled={status !== 'ready'}
        className="flex"
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Outlet />
      </div>
    </div>
  )
}
