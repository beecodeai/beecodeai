/**
 * 统一的链接打开工具
 *
 * - Capacitor 环境：使用 @capacitor/inappbrowser 的 openInSystemBrowser()
 *   （Chrome Custom Tabs / SFSafariViewController），在 APP 内打开，支持：
 *   - PDF 渲染（复用 Chrome 渲染引擎，WebView 无 PDF 插件）
 *   - 原生下载（Custom Tabs 集成 DownloadManager）
 *   - 关闭按钮返回 APP
 * - Web 环境：降级使用 window.open()
 */

import { isCapacitor } from './platform'

export async function openLink(url: string): Promise<void> {
  if (!url) return

  if (isCapacitor()) {
    try {
      const { InAppBrowser, DefaultSystemBrowserOptions } = await import('@capacitor/inappbrowser')
      await InAppBrowser.openInSystemBrowser({
        url,
        options: DefaultSystemBrowserOptions,
      })
    } catch (err) {
      console.error('[openLink] Error:', err)
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  } else {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}
