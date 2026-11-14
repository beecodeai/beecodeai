import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { resolveNativeBackAction, resolveRootBackAction } from '@/navigation/native-back-policy'
import { consumeOverlayBack } from '@/navigation/overlay-back'
import { isCapacitor } from '@/utils/platform'

export function NativeBackCoordinator() {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const { status, setupCanGoBack, cancelServerSwitch } = useAppRuntime()
  const currentRef = useRef({ pathname, status, setupCanGoBack, cancelServerSwitch, navigate })
  const lastBackTimeRef = useRef<number | null>(null)
  currentRef.current = { pathname, status, setupCanGoBack, cancelServerSwitch, navigate }

  useEffect(() => {
    if (!isCapacitor()) return

    let disposed = false
    let listener: { remove(): Promise<void> } | null = null

    void import('@capacitor/app')
      .then(({ App }) =>
        App.addListener('backButton', ({ canGoBack }) => {
          // 覆盖层（如下载确认 sheet）优先消费返回；不要在它打开时退路由/关预览。
          if (consumeOverlayBack()) return
          const current = currentRef.current
          const action = resolveNativeBackAction({
            pathname: current.pathname,
            appStatus: current.status,
            canGoBack,
            setupCanGoBack: current.setupCanGoBack,
          })
          if (action === 'version-parent') {
            current.navigate('/home?tab=profile', { replace: true })
            return
          }
          if (action === 'gate-entry') {
            // 没有历史可回：交回 gate，由当前状态决定显示本机页 / 开始使用 / 领取/登录页。
            current.navigate('/', { replace: true })
            return
          }
          if (action === 'history-back') {
            window.history.back()
            return
          }
          if (action === 'setup-cancel') {
            current.cancelServerSwitch()
            return
          }
          const rootAction = resolveRootBackAction({
            lastBackTime: lastBackTimeRef.current,
            now: Date.now(),
          })
          lastBackTimeRef.current = rootAction.lastBackTime
          if (rootAction.action === 'exit') void App.exitApp()
          else void App.minimizeApp()
        }),
      )
      .then((handle) => {
        if (disposed) void handle.remove()
        else listener = handle
      })
      .catch((error: unknown) => {
        console.error('[NativeBackCoordinator] failed to register backButton listener', error)
      })

    return () => {
      disposed = true
      if (listener) void listener.remove()
    }
  }, [])

  return null
}
