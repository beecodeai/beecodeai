import * as React from 'react'
import { isTouchPrimary } from '@/utils/platform'

/**
 * 监听媒体查询（SSR / 单测环境没有 matchMedia 时按 false 处理）。
 *
 * 弹层按「桌面 / 手机」切换外壳时用它：两端不是同一套交互，
 * 不能只靠 CSS 隐藏——那样两套 DOM 会同时挂载、焦点与返回键都会错。
 */
export function useMediaQuery(query: string): boolean {
  const getMatch = React.useCallback(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia(query).matches
  }, [query])

  const [matches, setMatches] = React.useState(getMatch)

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const list = window.matchMedia(query)
    const onChange = () => setMatches(list.matches)
    onChange()
    // 旧 Safari 只有 addListener；测试里的 matchMedia 桩可能两个都没有。
    if (typeof list.addEventListener === 'function') {
      list.addEventListener('change', onChange)
      return () => list.removeEventListener('change', onChange)
    }
    if (typeof list.addListener === 'function') {
      list.addListener(onChange)
      return () => list.removeListener?.(onChange)
    }
  }, [query])

  return matches
}

/** 桌面断点：与设计规范「小于 768 按手机布局」一致。 */
export function useIsDesktop(): boolean {
  return useMediaQuery('(min-width: 768px)')
}

/**
 * 「桌面缩放控件」判据：桌面布局 + 鼠标 / 触控板。
 *
 * 图片预览与标注页头共用它决定 −/+ 按钮、快捷键、双击缩放、WebKit 捏合是否启用。
 * 窄屏（<768，手机布局）和触摸设备都只留手势缩放：只看触控类型的话，桌面浏览器
 * 窗口缩到手机宽度时仍会渲染按钮，和手机布局「手势优先」不一致。
 */
export function useDesktopZoomControls(): boolean {
  const isDesktop = useIsDesktop()
  return isDesktop && !isTouchPrimary()
}
