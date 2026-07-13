/**
 * 统一的链接打开工具
 *
 * - Capacitor 环境 + 文件附件：使用 @capacitor/browser（系统浏览器，原生支持下载）
 * - Capacitor 环境 + 普通链接：使用 @capacitor/inappbrowser 的 openInWebView() 打开内嵌 WebView
 * - Web 环境：降级使用 window.open()
 */

import { isCapacitor } from './platform'

/**
 * @param url 完整 HTTP URL
 * @param isFileAttachment 是否为文件附件下载（Capacitor 下走系统浏览器以支持原生下载）
 */
export async function openLink(url: string, isFileAttachment = false): Promise<void> {
  if (!url) return

  if (isCapacitor()) {
    try {
      if (isFileAttachment) {
        // 文件附件：系统浏览器原生处理 Content-Disposition: attachment 下载
        const { Browser } = await import('@capacitor/browser')
        await Browser.open({ url })
      } else {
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
      }
    } catch (err) {
      console.error('[openLink] Error:', err)
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  } else {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}
