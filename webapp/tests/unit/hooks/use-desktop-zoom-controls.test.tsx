import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useDesktopZoomControls } from '@/hooks/use-media-query'

/**
 * 「桌面缩放控件」判据：桌面布局 + 鼠标 / 触控板。
 *
 * 图片预览和标注页头靠它决定 −/+ 按钮、快捷键、双击缩放是否启用。
 * 窄屏必须收（手机布局只留手势），触屏设备即使宽屏也收。
 */
function stubMatchMedia(matcher: (query: string) => boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: matcher(query),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useDesktopZoomControls', () => {
  it('桌面宽屏 + 鼠标：启用桌面缩放控件', () => {
    stubMatchMedia((query) => query === '(min-width: 768px)')
    expect(renderHook(() => useDesktopZoomControls()).result.current).toBe(true)
  })

  it('窄屏 + 鼠标（桌面浏览器窗口缩窄）：不启用，只留手势', () => {
    stubMatchMedia(() => false)
    expect(renderHook(() => useDesktopZoomControls()).result.current).toBe(false)
  })

  it('桌面宽屏 + 触摸设备：不启用', () => {
    stubMatchMedia((query) => query === '(min-width: 768px)' || query === '(pointer: coarse)')
    expect(renderHook(() => useDesktopZoomControls()).result.current).toBe(false)
  })
})
