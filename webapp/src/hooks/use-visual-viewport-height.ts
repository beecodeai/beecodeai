/**
 * useVisualViewportHeight — 视觉视口高度跟踪 Hook
 *
 * 监听 visualViewport 的 resize/scroll 事件，将当前可见高度写入
 * CSS 变量 --app-height。键盘弹出时 visualViewport.height 自动变小，
 * 所有使用 h-full 的元素通过 var(--app-height) 自动适配新高度。
 *
 * 零原生依赖，纯 W3C 标准 API，全局生效。
 */

import { useEffect } from 'react'

export function useVisualViewportHeight(): void {
  useEffect(() => {
    const update = () => {
      const height = window.visualViewport?.height ?? window.innerHeight
      document.documentElement.style.setProperty('--app-height', `${height}px`)
    }

    update()

    window.visualViewport?.addEventListener('resize', update)
    window.visualViewport?.addEventListener('scroll', update)

    return () => {
      window.visualViewport?.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('scroll', update)
    }
  }, [])
}
