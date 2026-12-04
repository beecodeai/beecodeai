/**
 * useVisualViewportHeight — 视觉视口高度跟踪 Hook
 *
 * 监听 visualViewport 的 resize/scroll 事件，将当前可见高度写入
 * CSS 变量 --app-height。键盘弹出时 visualViewport.height 自动变小，
 * 所有使用 h-full 的元素通过 var(--app-height) 自动适配新高度。
 *
 * 零原生依赖，纯 W3C 标准 API，全局生效。
 *
 * 补充：Android WebView 里键盘收起不一定派发 visualViewport resize（实测收起后
 * visualViewport.height 已恢复、但事件没来），变量会停在键盘态，页面只排到半屏。
 * 所以焦点离开输入框时补一次（键盘必然随之收起），并在稍后再确认一次。
 */

import { useEffect } from 'react'

export function useVisualViewportHeight(): void {
  useEffect(() => {
    const update = () => {
      const height = window.visualViewport?.height ?? window.innerHeight
      // 0 / NaN 不写：保留上一次正常值；从未写过时由 CSS 的 var(--app-height, 100%) 兜底。
      // 平台在键盘动画、进程暂停等时机会报 0，写进去会让 html/body/#root 高度变 0、整页空白且不自恢复。
      if (!(height > 0)) return
      document.documentElement.style.setProperty('--app-height', `${height}px`)
    }

    update()

    window.visualViewport?.addEventListener('resize', update)
    window.visualViewport?.addEventListener('scroll', update)
    // 键盘收起可能不派发 resize：失去焦点后补一次，再延迟确认一次（键盘动画收尾）
    const timers: number[] = []
    const scheduleUpdate = () => {
      for (const timer of timers.splice(0)) window.clearTimeout(timer)
      update()
      timers.push(window.setTimeout(update, 120))
      timers.push(window.setTimeout(update, 400))
    }
    document.addEventListener('focusout', scheduleUpdate)
    window.addEventListener('resize', update)

    return () => {
      for (const timer of timers) window.clearTimeout(timer)
      document.removeEventListener('focusout', scheduleUpdate)
      window.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('scroll', update)
    }
  }, [])
}
