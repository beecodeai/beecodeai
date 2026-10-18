/**
 * 打开 Gitea WebView SSO 的公共入口：取一次性 ticket，再用 App 内 WebView 打开。
 *
 * 「我的」Gitea 入口与电脑页「去 Gitea」按钮都走这里，避免两处各写一份 SSO 流程。
 * 'not-configured' 由调用方按角色决定提示与跳转（超管 / 非超管文案不同）；其余失败在这里 toast。
 */
import { toast } from 'sonner'
import { errorText, isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { openLink } from '@/utils/open-link'

export type OpenGiteaSsoResult = 'opened' | 'not-configured' | 'failed'

export async function openGiteaSso(): Promise<OpenGiteaSsoResult> {
  const client = getClient()
  if (!client) {
    toast.error('未连接服务器')
    return 'failed'
  }
  try {
    const { url } = await client.gitea.ssoTicket()
    await openLink(url)
    return 'opened'
  } catch (error) {
    if (isSdkError(error) && error.code === 'OidcNotConfigured') return 'not-configured'
    toast.error(errorText(error))
    return 'failed'
  }
}
