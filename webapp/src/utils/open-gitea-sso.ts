/**
 * 打开 Gitea WebView SSO 的公共入口：取一次性 ticket，再用 App 内 WebView 打开。
 *
 * 「我的」Gitea 入口与电脑页「去 Gitea」按钮都走这里，避免两处各写一份 SSO 流程。
 * 'not-configured' 由调用方按角色决定提示与跳转（超管 / 非超管文案不同）；其余失败在这里 toast。
 *
 * 移动端 Capacitor 在打开前挂 browserClosed，关闭后调 gitea/syncSelf 兜底；
 * 桌面 / 浏览器没有可靠的关闭事件，不承诺首次自动加入，由第二次打开或团队页按钮补。
 */
import type { PluginListenerHandle } from '@capacitor/core'
import { toast } from 'sonner'
import { errorText, isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { getWebViewOptions, openLink } from '@/utils/open-link'
import { isCapacitor } from '@/utils/platform'

export type OpenGiteaSsoResult = 'opened' | 'not-configured' | 'failed'

// App 一次只开一个 Gitea WebView；重开时替换旧监听，避免叠加。
let closeHandle: PluginListenerHandle | null = null

/** 打开 App 内 WebView；关闭时回调一次。打开失败移除监听，不残留。 */
async function openGiteaWebView(url: string, onClosed: () => void): Promise<void> {
  const { InAppBrowser } = await import('@capacitor/inappbrowser')
  if (closeHandle) {
    await closeHandle.remove()
    closeHandle = null
  }
  closeHandle = await InAppBrowser.addListener('browserClosed', () => {
    void closeHandle?.remove()
    closeHandle = null
    try {
      onClosed()
    } catch (error) {
      console.warn('[gitea] onClosed failed', error)
    }
  })
  try {
    await InAppBrowser.openInWebView({ url, options: await getWebViewOptions() })
  } catch (error) {
    await closeHandle?.remove()
    closeHandle = null
    throw error
  }
}

export async function openGiteaSso(): Promise<OpenGiteaSsoResult> {
  const client = getClient()
  if (!client) {
    toast.error('未连接服务器')
    return 'failed'
  }
  try {
    const { url } = await client.gitea.ssoTicket()
    if (isCapacitor()) {
      await openGiteaWebView(url, () => {
        void client.gitea.syncSelf().catch((error) => {
          console.warn('[gitea] syncSelf failed', error)
        })
      })
    } else {
      await openLink(url)
    }
    return 'opened'
  } catch (error) {
    if (isSdkError(error) && error.code === 'OidcNotConfigured') return 'not-configured'
    if (isSdkError(error)) toast.error(errorText(error))
    else {
      console.error('[gitea] open failed', error)
      toast.error('无法打开 Gitea，请稍后重试')
    }
    return 'failed'
  }
}
