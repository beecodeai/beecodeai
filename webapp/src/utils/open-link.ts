/**
 * 统一的链接打开工具
 *
 * - openLink()：外部网页链接总入口——桌面端（Tauri）走系统默认浏览器；
 *   移动端（Capacitor）用 APP 内 WebView；Web 环境 window.open()
 * - openAttachment()：按文件类型路由——桌面端下载类直接下载、非下载类走系统默认浏览器；
 *   移动端非下载类走 APP 内 WebView；Web 环境 window.open()
 * - openLinkInBrowser()：系统浏览器（桌面 open_external；移动 Chrome Custom Tabs；Web 新标签页）
 */

import type { SystemBrowserOptions, WebViewOptions } from '@capacitor/inappbrowser'
import { toast } from 'sonner'
import { enqueueDownload, extractFilename } from '@/plugins/file-download'
import { tauriInvoke } from '@/services/tauri-invoke'
import { requiresDownloadChannel } from './file-action'
import { isCapacitor, isTauri } from './platform'

/** 缓存一次构造的 WebViewOptions（openInWebView 用） */
let _cachedWebViewOptions: WebViewOptions | null = null

export async function getWebViewOptions(): Promise<WebViewOptions> {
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

/** 需要直接下载的文件名判定；扩展名清单收拢在 file-action.ts。 */
export function needsDownloadFilename(filename: string): boolean {
  return requiresDownloadChannel(filename)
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
 * 打开外部网页链接：
 * - 桌面端（Tauri）：系统默认浏览器（open_external）
 * - 移动端（Capacitor）：APP 内 WebView
 * - Web 环境：window.open()
 */
export async function openLink(url: string): Promise<void> {
  if (!url) return

  if (isTauri()) {
    try {
      await tauriInvoke('open_external', { url })
    } catch (err) {
      console.error('[openLink] Error:', err)
      toast.error('无法打开网页，请稍后重试')
    }
    return
  }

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
 * 打开附件链接——按平台与文件类型自动路由：
 * - 桌面端：下载类（Office/zip 等）直接下载；其它走系统默认浏览器
 * - 移动端：下载类走 DownloadManager；其它走 APP 内 WebView
 * - Web 环境：下载类走下载，其它 window.open()
 */
export async function openAttachment(url: string): Promise<void> {
  if (!url) return

  if (isTauri()) {
    try {
      if (needsDownload(url)) {
        const dlUrl = new URL(url)
        dlUrl.searchParams.set('download', '1')
        await enqueueDownload({ url: dlUrl.toString(), filename: extractFilename(url) })
      } else {
        await tauriInvoke('open_external', { url })
      }
    } catch (err) {
      console.error('[openAttachment] Error:', err)
      toast.error('无法打开文件，请稍后重试')
    }
    return
  }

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
 * 在系统默认浏览器中打开链接（桌面 open_external；移动 Chrome Custom Tabs；Web 新标签页）
 * 用于：桌面端外部网页链接、CodeBuddy OAuth 等系统浏览器场景
 */
export async function openLinkInBrowser(url: string): Promise<void> {
  if (!url) return

  if (isTauri()) {
    try {
      await tauriInvoke('open_external', { url })
    } catch (err) {
      console.error('[openLinkInBrowser] Error:', err)
      toast.error('无法打开浏览器，请稍后重试')
    }
    return
  }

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
