import * as React from 'react'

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
