/**
 * 统一的链接打开工具
 *
 * - Capacitor 环境：使用 @capacitor/inappbrowser 的 openInWebView() 打开内嵌 WebView
 * - Web 环境：降级使用 window.open()
 */

import { isCapacitor } from './platform'

export async function openLink(url: string): Promise<void> {
  if (!url) return

  if (isCapacitor()) {
    try {
      const { InAppBrowser, DefaultWebViewOptions } = await import('@capacitor/inappbrowser')
      await InAppBrowser.openInWebView({
        url,
        options: {
          ...DefaultWebViewOptions,
          closeButtonText: '✕',
          clearCache: false,
          clearSessionCache: false,
        },
      })
    } catch (err) {
      console.error('[openLink] Error with InAppBrowser:', err)
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  } else {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}
