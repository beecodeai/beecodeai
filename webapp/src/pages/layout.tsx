import { useEffect } from 'react'
import { Outlet } from 'react-router'
import { ErrorBoundary } from '@/components/error-boundary'
import { Toaster } from '@/components/ui/sonner'
import { useVisualViewportHeight } from '@/hooks/use-visual-viewport-height'
import { isCapacitor } from '@/utils/platform'

export function Layout() {
  useVisualViewportHeight()

  useEffect(() => {
    // 仅在 Capacitor 原生环境中注册 Android 返回按钮监听
    if (!isCapacitor()) return

    let lastBackTime = 0
    let listener: { remove(): Promise<void> } | null = null

    const setup = async () => {
      const { App } = await import('@capacitor/app')
      listener = await App.addListener('backButton', ({ canGoBack }) => {
        if (canGoBack) {
          window.history.back()
        } else {
          // 根页面双击返回退出，单击最小化
          const now = Date.now()
          if (now - lastBackTime < 2000) {
            App.exitApp()
          } else {
            lastBackTime = now
            App.minimizeApp()
          }
        }
      })
    }

    setup()

    return () => {
      listener?.remove()
    }
  }, [])

  return (
    <div
      className="flex h-full flex-col overflow-hidden"
      style={{ paddingTop: 'var(--safe-area-top)' }}
    >
      <Toaster
        position="top-center"
        theme="system"
        richColors
        closeButton
        style={{ top: 'calc(16px + var(--safe-area-top))' }}
      />
      <ErrorBoundary>
        <Outlet />
      </ErrorBoundary>
    </div>
  )
}
