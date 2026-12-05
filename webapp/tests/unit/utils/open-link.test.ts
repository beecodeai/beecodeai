import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockToastError } = vi.hoisted(() => ({ mockToastError: vi.fn() }))

vi.mock('sonner', () => ({ toast: { error: mockToastError, success: vi.fn() } }))

describe('openLink', () => {
  beforeEach(() => {
    vi.resetModules()
    mockToastError.mockClear()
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
        DefaultWebViewOptions: {
          showToolbar: true,
          showURL: true,
          showNavigationButtons: true,
          android: {},
          iOS: {},
        },
      }))

      const { openLink } = await import('@/utils/open-link')
      await openLink('https://example.com')

      expect(openInWebViewMock).toHaveBeenCalledWith({
        url: 'https://example.com',
        options: expect.objectContaining({
          showToolbar: true,
          showURL: true,
          showNavigationButtons: true,
          closeButtonText: '✕',
        }),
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
        DefaultWebViewOptions: {
          showToolbar: true,
          showURL: true,
          showNavigationButtons: true,
          android: {},
          iOS: {},
        },
      }))

      const { openLink } = await import('@/utils/open-link')
      const result = openLink('https://example.com')

      expect(result).toBeInstanceOf(Promise)
    })

    it('InAppBrowser 失败时给出错误提示，不再走系统浏览器', async () => {
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
      })
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)

      vi.doMock('@capacitor/inappbrowser', () => ({
        InAppBrowser: {
          openInWebView: vi.fn().mockRejectedValue(new Error('plugin error')),
        },
        DefaultWebViewOptions: {
          showToolbar: true,
          showURL: true,
          showNavigationButtons: true,
          android: {},
          iOS: {},
        },
      }))

      const { openLink } = await import('@/utils/open-link')
      await openLink('https://example.com')

      expect(mockToastError).toHaveBeenCalledWith('无法打开网页，请稍后重试')
      expect(openSpy).not.toHaveBeenCalled()
    })
  })
})

describe('openAttachment', () => {
  beforeEach(() => {
    vi.resetModules()
    mockToastError.mockClear()
    delete (window as Record<string, unknown>).Capacitor
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('web 环境', () => {
    it('Office/zip 文件走 enqueueDownload（带 download=1）', async () => {
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
      const appendSpy = vi.spyOn(document.body, 'appendChild')

      const { openAttachment } = await import('@/utils/open-link')
      await openAttachment('https://files.example.test/download?id=a-1&name=test.docx')

      expect(clickSpy).toHaveBeenCalledTimes(1)
      const anchor = appendSpy.mock.calls[0]?.[0] as HTMLAnchorElement
      expect(anchor.getAttribute('href')).toContain('download=1')
      expect(anchor.getAttribute('href')).toContain('test.docx')
      expect(anchor.download).toBe('test.docx')
      // 跨域地址返回网页时 download 属性会被忽略：新标签兜住，应用页面不被顶掉。
      expect(anchor.target).toBe('_blank')
    })

    it('非 Office/zip 文件走 window.open', async () => {
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)

      const { openAttachment } = await import('@/utils/open-link')
      await openAttachment('https://files.example.test/download?id=a-2&name=test.pdf')

      expect(openSpy).toHaveBeenCalledWith(
        expect.stringContaining('test.pdf'),
        '_blank',
        'noopener,noreferrer',
      )
      // PDF should NOT have download=1 appended
      const callArg = (openSpy.mock.calls[0] as string[])[0] as string
      expect(callArg).not.toContain('download=1')
    })
  })

  describe('Capacitor 环境', () => {
    it('InAppBrowser 失败时给出错误提示，不再走系统浏览器', async () => {
      vi.stubGlobal('Capacitor', {
        isNativePlatform: () => true,
      })
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)

      vi.doMock('@capacitor/inappbrowser', () => ({
        InAppBrowser: {
          openInWebView: vi.fn().mockRejectedValue(new Error('plugin error')),
        },
        DefaultWebViewOptions: {
          showToolbar: true,
          showURL: true,
          showNavigationButtons: true,
          android: {},
          iOS: {},
        },
      }))

      const { openAttachment } = await import('@/utils/open-link')
      await openAttachment('https://files.example.test/download?id=a-3&name=note.txt')

      expect(mockToastError).toHaveBeenCalledWith('无法打开文件，请稍后重试')
      expect(openSpy).not.toHaveBeenCalled()
    })
  })
})
