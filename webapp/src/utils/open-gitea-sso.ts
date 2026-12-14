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
import type { PullRequestLink } from '@/lib/schemas/task-events'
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

/** 打开 SSO 交接 URL：Capacitor 用 App 内 WebView，桌面 / 浏览器用 openLink。 */
async function openSsoUrl(url: string, onClosed: () => void): Promise<void> {
  if (isCapacitor()) await openGiteaWebView(url, onClosed)
  else await openLink(url)
}

export async function openGiteaSso(): Promise<OpenGiteaSsoResult> {
  const client = getClient()
  if (!client) {
    toast.error('未连接服务器')
    return 'failed'
  }
  try {
    const { url } = await client.gitea.ssoTicket()
    await openSsoUrl(url, () => {
      void client.gitea.syncSelf().catch((error) => {
        console.warn('[gitea] syncSelf failed', error)
      })
    })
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

/**
 * 从 PR 等界面打开内置 Gitea 页面：取一次性 ticket 后走 SSO，登录完成回到 target。
 *
 * 外部 Gitea / SSO 未配置时直接打开（保持现状）；其它异常提示，不打开注定 404 的页面。
 * 打开方式与 openGiteaSso 一致（App 内 WebView / Web 新标签页），不另造占位标签页。
 */
export async function openGiteaLink(target: string): Promise<void> {
  const client = getClient()
  if (!client) {
    await openLink(target)
    return
  }
  try {
    const { url } = await client.gitea.ssoTicket(target)
    await openSsoUrl(url, () => {
      void client.gitea.syncSelf().catch((error) => {
        console.warn('[gitea] syncSelf failed', error)
      })
    })
  } catch (error) {
    if (
      isSdkError(error) &&
      (error.code === 'OidcNotConfigured' || error.code === 'InvalidParams')
    ) {
      await openLink(target)
      return
    }
    console.error('[gitea] open link failed', error)
    toast.error('无法打开 Gitea，请稍后重试')
  }
}

/** PR sheet 页头等入口：内置 Gitea 走 SSO，其它平台仍直接打开。 */
export function openPullRequestLink(
  link: Pick<PullRequestLink, 'href' | 'platform'>,
): Promise<void> {
  if (link.platform === 'gitea') return openGiteaLink(link.href)
  return openLink(link.href)
}
