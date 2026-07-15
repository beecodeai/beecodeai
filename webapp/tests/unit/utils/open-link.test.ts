import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('openLink', () => {
  beforeEach(() => {
    vi.resetModules()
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
    it('调用 InAppBrowser.openInSystemBrowser 打开链接', async () => {
      const openInSystemBrowserMock = vi.fn().mockResolvedValue(undefined)

      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
      })

      vi.doMock('@capacitor/inappbrowser', () => ({
        InAppBrowser: {
          openInSystemBrowser: openInSystemBrowserMock,
        },
        DefaultSystemBrowserOptions: { android: {}, iOS: {} },
      }))

      const { openLink } = await import('@/utils/open-link')
      await openLink('https://example.com')

      expect(openInSystemBrowserMock).toHaveBeenCalledWith({
        url: 'https://example.com',
        options: { android: {}, iOS: {} },
      })
    })

    it('异步返回 Promise', async () => {
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
      })

      vi.doMock('@capacitor/inappbrowser', () => ({
        InAppBrowser: {
          openInSystemBrowser: vi.fn().mockResolvedValue(undefined),
        },
        DefaultSystemBrowserOptions: { android: {}, iOS: {} },
      }))

      const { openLink } = await import('@/utils/open-link')
      const result = openLink('https://example.com')

      expect(result).toBeInstanceOf(Promise)
    })

    it('InAppBrowser 失败时降级到 window.open', async () => {
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
      })
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)

      vi.doMock('@capacitor/inappbrowser', () => ({
        InAppBrowser: {
          openInSystemBrowser: vi.fn().mockRejectedValue(new Error('plugin error')),
        },
        DefaultSystemBrowserOptions: { android: {}, iOS: {} },
      }))

      const { openLink } = await import('@/utils/open-link')
      await openLink('https://example.com')

      expect(openSpy).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer')
    })
  })
})
