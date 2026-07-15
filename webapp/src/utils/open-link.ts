/**
 * 统一的链接打开工具
 *
 * - Capacitor 环境：使用 @capacitor/inappbrowser 的 openInSystemBrowser()
 *   （Chrome Custom Tabs / SFSafariViewController），在 APP 内打开，支持：
 *   - PDF 渲染（复用 Chrome 渲染引擎，WebView 无 PDF 插件）
 *   - 原生下载（Custom Tabs 集成 DownloadManager）
 *   - 关闭按钮返回 APP
 * - Web 环境：降级使用 window.open()
 *
 * Android 统一使用 FULL_SCREEN 模式（无 Bottom Sheet 拖拽箭头）。
 */

import type { SystemBrowserOptions } from '@capacitor/inappbrowser'
import { isCapacitor } from './platform'

/** 缓存一次构造的 SystemBrowserOptions */
let _cachedOptions: SystemBrowserOptions | null = null

async function getSystemBrowserOptions(): Promise<SystemBrowserOptions> {
  if (_cachedOptions) return _cachedOptions
  const { DefaultSystemBrowserOptions, AndroidViewStyle } = await import('@capacitor/inappbrowser')
  _cachedOptions = {
    ...DefaultSystemBrowserOptions,
    android: {
      ...DefaultSystemBrowserOptions.android,
      viewStyle: AndroidViewStyle.FULL_SCREEN,
    },
  }
  return _cachedOptions
}

export async function openLink(url: string): Promise<void> {
  if (!url) return

  if (isCapacitor()) {
    try {
      const { InAppBrowser } = await import('@capacitor/inappbrowser')
      await InAppBrowser.openInSystemBrowser({
        url,
        options: await getSystemBrowserOptions(),
      })
    } catch (err) {
      console.error('[openLink] Error:', err)
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  } else {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}
