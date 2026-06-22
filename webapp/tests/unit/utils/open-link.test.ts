import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('openLink', () => {
  beforeEach(() => {
    vi.resetModules()
    // 确保 Capacitor 全局变量不存在（非 Capacitor 环境）
    delete (window as Record<string, unknown>).Capacitor
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('web 环境 (非 Capacitor)', () => {
    it('调用 window.open 打开链接', async () => {
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)

      const { openLink } = await import('@/utils/open-link')
      openLink('https://example.com')

      expect(openSpy).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer')
    })

    it('默认使用 _blank 目标', async () => {
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)

      const { openLink } = await import('@/utils/open-link')
      openLink('https://example.com')

      expect(openSpy).toHaveBeenCalledTimes(1)
      expect(openSpy.mock.calls[0][1]).toBe('_blank')
    })
  })

  describe('Capacitor 环境', () => {
    it('调用 InAppBrowser.openInWebView 打开链接', async () => {
      const openInWebViewMock = vi.fn().mockResolvedValue(undefined)

      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
      })

      vi.doMock('@capacitor/inappbrowser', () => ({
        InAppBrowser: {
          openInWebView: openInWebViewMock,
        },
        DefaultWebViewOptions: {},
      }))

      const { openLink } = await import('@/utils/open-link')
      await openLink('https://example.com')

      expect(openInWebViewMock).toHaveBeenCalledWith({
        url: 'https://example.com',
        options: {
          closeButtonText: '✕',
          clearCache: false,
          clearSessionCache: false,
        },
      })
    })

    it('异步返回 Promise', async () => {
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
      })

      vi.doMock('@capacitor/inappbrowser', () => ({
        InAppBrowser: {
          openInWebView: vi.fn().mockResolvedValue(undefined),
        },
        DefaultWebViewOptions: {},
      }))

      const { openLink } = await import('@/utils/open-link')
      const result = openLink('https://example.com')

      expect(result).toBeInstanceOf(Promise)
    })
  })

  describe('attachment:// 协议', () => {
    it('不处理 attachment:// 链接（应由 Markdown 渲染器预处理）', async () => {
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)

      const { openLink } = await import('@/utils/open-link')
      openLink('attachment://20260617/image.png')

      expect(openSpy).toHaveBeenCalledWith(
        'attachment://20260617/image.png',
        '_blank',
        'noopener,noreferrer',
      )
    })
  })
})
