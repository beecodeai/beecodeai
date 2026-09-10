/**
 * 统一的链接打开工具
 *
 * - openLink()：在 APP 内 WebView 打开链接（带导航栏）
 * - openAttachment()：按文件类型路由——PDF/网页走 WebView，Office/zip 直接下载
 * - openLinkInBrowser()：使用系统浏览器（Chrome Custom Tabs），作为"用浏览器打开"备用
 * - Web 环境：降级使用 window.open()
 */

import type { SystemBrowserOptions, WebViewOptions } from '@capacitor/inappbrowser'
import { enqueueDownload, extractFilename } from '@/plugins/file-download'
import { isCapacitor } from './platform'

/** 缓存一次构造的 WebViewOptions（openInWebView 用） */
let _cachedWebViewOptions: WebViewOptions | null = null

async function getWebViewOptions(): Promise<WebViewOptions> {
  if (_cachedWebViewOptions) return _cachedWebViewOptions
  const { DefaultWebViewOptions } = await import('@capacitor/inappbrowser')
  _cachedWebViewOptions = {
    ...DefaultWebViewOptions,
    showToolbar: true,
    showURL: true,
    showNavigationButtons: true,
    closeButtonText: '✕',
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

/** 需要直接下载（走 DownloadManager）的文件扩展名 */
const DOWNLOAD_EXTENSIONS = [
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.apk',
  '.dmg',
  '.exe',
  '.msi',
]

/** 根据文件名判断是否需要走下载通道（下载直通分流，保持现状行为） */
export function needsDownloadFilename(filename: string): boolean {
  const lower = filename.toLowerCase()
  return DOWNLOAD_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

/** 根据 URL 扩展名判断是否需要走下载通道 */
export function needsDownload(url: string): boolean {
  try {
    return needsDownloadFilename(extractFilename(url))
  } catch {
    return false
  }
}

/**
 * 在 APP 内 WebView 打开链接（显示导航栏与 URL 地址）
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
 * 打开附件链接——按文件类型自动路由：
 * - Office/zip/二进制 → Android DownloadManager 直接下载
 * - PDF/网页/图片 → openInWebView（内置 PDF.js，带导航栏）
 */
export async function openAttachment(url: string): Promise<void> {
  if (!url) return

  if (isCapacitor()) {
    try {
      if (needsDownload(url)) {
        // Append download=1 to request a browser download response
        const dlUrl = new URL(url)
        dlUrl.searchParams.set('download', '1')
        await enqueueDownload({
          url: dlUrl.toString(),
          filename: extractFilename(url),
        })
      } else {
        const { InAppBrowser } = await import('@capacitor/inappbrowser')
        await InAppBrowser.openInWebView({
          url,
          options: await getWebViewOptions(),
        })
      }
    } catch (err) {
      console.error('[openAttachment] Error:', err)
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  } else {
    if (needsDownload(url)) {
      const dlUrl = new URL(url)
      dlUrl.searchParams.set('download', '1')
      await enqueueDownload({ url: dlUrl.toString(), filename: extractFilename(url) })
    } else {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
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
