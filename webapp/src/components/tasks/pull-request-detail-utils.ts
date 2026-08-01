import type { PullRequestMergeResult } from '@/lib/schemas/pull-request'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { isSdkError } from '@/lib/sdk/errors'

export interface PullRequestErrorPresentation {
  title: string
  guidance: string | null
  diagnostic: string | null
}

export function canonicalLinkUrl(link: PullRequestLink): string {
  try {
    const url = new URL(link.href)
    url.search = ''
    url.hash = ''
    url.pathname = url.pathname.replace(/\/$/, '')
    return url.toString()
  } catch {
    return link.href
  }
}

export function extractMergeDiagnostic(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const diagnostic = (data as { diagnostic?: unknown }).diagnostic
  return typeof diagnostic === 'string' && diagnostic.length > 0 ? diagnostic : null
}

export function extractCliSucceeded(data: unknown): boolean | null {
  if (!data || typeof data !== 'object') return null
  const succeeded = (data as { cli_succeeded?: unknown }).cli_succeeded
  return typeof succeeded === 'boolean' ? succeeded : null
}

export function extractCliDiagnostic(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const diagnostic = (data as { cli_diagnostic?: unknown }).cli_diagnostic
  return typeof diagnostic === 'string' && diagnostic.length > 0 ? diagnostic : null
}

export function platformName(value: unknown): string {
  if (value === 'github') return 'GitHub'
  if (value === 'gitlab') return 'GitLab'
  if (value === 'gitee') return 'Gitee'
  return '平台'
}

export function formatPullRequestError(error: unknown): PullRequestErrorPresentation {
  if (!isSdkError(error) || !error.data || typeof error.data !== 'object') {
    return {
      title: error instanceof Error ? error.message : '读取 PR/MR 失败',
      guidance: null,
      diagnostic: null,
    }
  }
  const data = error.data as { platform?: unknown; reason?: unknown; diagnostic?: unknown }
  const platform = platformName(data.platform)
  const diagnostic = typeof data.diagnostic === 'string' ? data.diagnostic : null
  if (data.reason === 'not_installed') {
    const tool =
      data.platform === 'github'
        ? 'gh'
        : data.platform === 'gitlab'
          ? 'glab'
          : 'mcporter 与 Gitee MCP'
    return {
      title: `${platform} 工具未安装`,
      guidance: `请在 daemon 所在设备安装 ${tool}。`,
      diagnostic,
    }
  }
  if (data.reason === 'unauthenticated') {
    const login =
      data.platform === 'gitee' ? 'Gitee MCP' : data.platform === 'github' ? 'gh' : 'glab'
    return {
      title: `${platform} 尚未登录`,
      guidance: `请在 daemon 所在设备完成 ${login} 登录。`,
      diagnostic,
    }
  }
  if (data.reason === 'timeout')
    return { title: `${platform} 请求超时`, guidance: '请稍后刷新重试。', diagnostic }
  if (data.reason === 'unavailable')
    return { title: `${platform} 暂时无法访问`, guidance: '请检查 daemon 网络后重试。', diagnostic }
  if (data.reason === 'invalid_output') {
    return {
      title: `${platform} 返回了无法识别的结果`,
      guidance: '请升级平台工具后重试。',
      diagnostic,
    }
  }
  return { title: error.message, guidance: null, diagnostic }
}

export function mergeFailureText(
  reason: PullRequestMergeResult['cli_failure_reason'],
): string | null {
  if (reason === 'unauthenticated') return '平台登录已失效，请在 daemon 所在设备重新登录'
  if (reason === 'timeout') return '平台命令执行超时'
  if (reason === 'unavailable') return '平台暂时无法访问'
  if (reason === 'invalid_output') return '平台工具返回了无法识别的结果'
  if (reason === 'rejected') return '平台拒绝了本次合并'
  if (reason === 'unknown') return '平台命令执行失败'
  return null
}

export function formatLinkIdentity(link: PullRequestLink): string {
  const platform = platformName(link.platform)
  const kind = link.platform === 'gitlab' ? 'MR' : 'PR'
  return `${platform} · ${link.repository_path} · ${kind} ${link.number}`
}
