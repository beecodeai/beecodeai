/**
 * 统一的链接打开工具
 *
 * - 默认使用 openInWebView() 在 APP 内 WebView 打开，工具栏隐藏
 * - openLinkInBrowser() 使用系统浏览器（Chrome Custom Tabs），作为"用浏览器打开"备用
 * - Web 环境：降级使用 window.open()
 */

import type { SystemBrowserOptions, WebViewOptions } from '@capacitor/inappbrowser'
import { isCapacitor } from './platform'

/** 缓存一次构造的 WebViewOptions（openInWebView 用） */
let _cachedWebViewOptions: WebViewOptions | null = null

async function getWebViewOptions(): Promise<WebViewOptions> {
  if (_cachedWebViewOptions) return _cachedWebViewOptions
  const { DefaultWebViewOptions } = await import('@capacitor/inappbrowser')
  _cachedWebViewOptions = {
    ...DefaultWebViewOptions,
    showToolbar: false,
    showURL: false,
    showNavigationButtons: false,
  }
  return _cachedWebViewOptions
}

/** 缓存一次构造的 SystemBrowserOptions（openInSystemBrowser 用） */
let _cachedSystemOptions: SystemBrowserOptions | null = null

async function getSystemBrowserOptions(): Promise<SystemBrowserOptions> {
  if (_cachedSystemOptions) return _cachedSystemOptions
  const { DefaultSystemBrowserOptions, AndroidViewStyle } = await import('@capacitor/inappbrowser')
  _cachedSystemOptions = {
    ...DefaultSystemBrowserOptions,
    android: {
      ...DefaultSystemBrowserOptions.android,
      viewStyle: AndroidViewStyle.FULL_SCREEN,
    },
  }
  return _cachedSystemOptions
}

/**
 * 在 APP 内 WebView 打开链接（无工具栏）
 * Web 环境降级为 window.open()
 */
export async function openLink(url: string): Promise<void> {
  if (!url) return

  if (isCapacitor()) {
    try {
      const { InAppBrowser } = await import('@capacitor/inappbrowser')
      await InAppBrowser.openInWebView({
        url,
        options: await getWebViewOptions(),
      })
    } catch (err) {
      console.error('[openLink] Error:', err)
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  } else {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}

/**
 * 在系统浏览器（Chrome Custom Tabs）中打开链接
 * 用于"用浏览器打开"菜单项
 */
export async function openLinkInBrowser(url: string): Promise<void> {
  if (!url) return

  if (isCapacitor()) {
    try {
      const { InAppBrowser } = await import('@capacitor/inappbrowser')
      await InAppBrowser.openInSystemBrowser({
        url,
        options: await getSystemBrowserOptions(),
      })
    } catch (err) {
      console.error('[openLinkInBrowser] Error:', err)
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  } else {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}
