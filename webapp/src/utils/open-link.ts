/**
 * 统一的链接打开工具
 *
 * - openLink()：在 APP 内 WebView 打开链接（带导航栏）
 * - openAttachment()：按文件类型路由——非下载类附件走 WebView（HTML 已改走内置预览），Office/zip 等直接下载
 * - openLinkInBrowser()：使用系统浏览器（Chrome Custom Tabs），仅用于必须系统浏览器的场景（如 OAuth）
 * - Web 环境：降级使用 window.open()
 */

import type { SystemBrowserOptions, WebViewOptions } from '@capacitor/inappbrowser'
import { toast } from 'sonner'
import { enqueueDownload, extractFilename } from '@/plugins/file-download'
import { fileActionKind } from './file-action'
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

/** 需要直接下载的文件名判定；扩展名清单收拢在 file-action.ts（唯一判据）。 */
export function needsDownloadFilename(filename: string): boolean {
  return fileActionKind(filename) === 'download'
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
      toast.error('无法打开网页，请稍后重试')
    }
  } else {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}

/**
 * 打开附件链接——按文件类型自动路由：
 * - Office/zip/二进制 → Android DownloadManager 直接下载
 * - PDF/图片 → openInWebView（内置 PDF.js，带导航栏）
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
      toast.error('无法打开文件，请稍后重试')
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
 * 仅用于必须走系统浏览器的场景（如 CodeBuddy OAuth）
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
