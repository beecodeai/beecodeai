import type { PullRequestMergeResult } from '@/lib/schemas/pull-request'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { errorText, isSdkError } from '@/lib/sdk'

export interface PullRequestErrorPresentation {
  title: string
  guidance: string | null
  diagnostic: string | null
  computerName: string | null
}

function extractComputerName(data: Record<string, unknown>): string | null {
  const execution = (data as { executionComputer?: unknown }).executionComputer
  if (!execution || typeof execution !== 'object') return null
  const name = (execution as { name?: unknown }).name
  return typeof name === 'string' && name.length > 0 ? name : null
}

function targetComputer(computerName: string | null, action: string): string {
  return computerName ? `请在 ${computerName} 上${action}` : `请在目标电脑${action}`
}

export function canonicalLinkUrl(link: PullRequestLink): string {
  return link.canonicalUrl
}

export function extractMergeDiagnostic(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const diagnostic = (data as { diagnostic?: unknown }).diagnostic
  return typeof diagnostic === 'string' && diagnostic.length > 0 ? diagnostic : null
}

export function extractCliSucceeded(data: unknown): boolean | null {
  if (!data || typeof data !== 'object') return null
  const succeeded = (data as { cliSucceeded?: unknown }).cliSucceeded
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
  if (value === 'gitea') return 'Gitea'
  return '平台'
}

export function formatPullRequestError(error: unknown): PullRequestErrorPresentation {
  if (!isSdkError(error) || !error.data || typeof error.data !== 'object') {
    return {
      title: errorText(error),
      guidance: null,
      diagnostic: null,
      computerName: null,
    }
  }
  const data = error.data as {
    platform?: unknown
    reason?: unknown
    diagnostic?: unknown
    executionComputer?: unknown
  }
  const platform = platformName(data.platform)
  const diagnostic = typeof data.diagnostic === 'string' ? data.diagnostic : null
  const computerName = extractComputerName(data)
  if (data.reason === 'not_installed') {
    if (data.platform === 'gitea') {
      return {
        title: `${platform} 工具未安装`,
        guidance: targetComputer(computerName, '安装并登录 Gitea CLI（tea）。'),
        diagnostic,
        computerName,
      }
    }
    const tool =
      data.platform === 'github'
        ? 'gh'
        : data.platform === 'gitlab'
          ? 'glab'
          : data.platform === 'gitee'
            ? 'mcporter 与 Gitee MCP'
            : null
    if (tool === null) {
      return {
        title: `${platform} 暂时不可用`,
        guidance: targetComputer(computerName, '检查访问令牌与网络后重试。'),
        diagnostic,
        computerName,
      }
    }
    return {
      title: `${platform} 工具未安装`,
      guidance: targetComputer(computerName, `安装 ${tool}。`),
      diagnostic,
      computerName,
    }
  }
  if (data.reason === 'unauthenticated') {
    const login =
      data.platform === 'github'
        ? 'gh'
        : data.platform === 'gitlab'
          ? 'glab'
          : data.platform === 'gitee'
            ? 'Gitee MCP'
            : null
    if (login === null) {
      return {
        title: `${platform} 尚未登录`,
        guidance: targetComputer(computerName, '完成 Gitea CLI（tea）登录。'),
        diagnostic,
        computerName,
      }
    }
    return {
      title: `${platform} 尚未登录`,
      guidance: targetComputer(computerName, `完成 ${login} 登录。`),
      diagnostic,
      computerName,
    }
  }
  if (data.reason === 'timeout')
    return { title: `${platform} 请求超时`, guidance: '请稍后刷新重试。', diagnostic, computerName }
  if (data.reason === 'unavailable')
    return {
      title: `${platform} 暂时无法访问`,
      guidance: targetComputer(computerName, '检查网络后重试。'),
      diagnostic,
      computerName,
    }
  if (data.reason === 'not_found') {
    return {
      title: `${platform} 变更不存在`,
      guidance: '请确认链接正确并稍后重试；持续失败时请检查执行电脑上的平台账号是否有访问权限。',
      diagnostic,
      computerName,
    }
  }
  if (data.reason === 'invalid_output') {
    return {
      title: `${platform} 返回了无法识别的结果`,
      guidance: data.platform === 'gitea' ? '请稍后重试或让智能体排查。' : '请升级平台工具后重试。',
      diagnostic,
      computerName,
    }
  }
  return { title: errorText(error), guidance: null, diagnostic, computerName }
}

export function mergeFailureText(
  reason: PullRequestMergeResult['cliFailureReason'],
): string | null {
  if (reason === 'unauthenticated') return '平台登录已失效，请在目标电脑重新登录'
  if (reason === 'timeout') return '平台命令执行超时'
  if (reason === 'unavailable') return '平台暂时无法访问'
  if (reason === 'not_found') return '平台没有找到这个变更'
  if (reason === 'invalid_output') return '平台工具返回了无法识别的结果'
  if (reason === 'rejected') return '平台拒绝了本次合并'
  if (reason === 'unknown') return '平台命令执行失败'
  return null
}

export function formatLinkIdentity(link: PullRequestLink): string {
  const platform = platformName(link.platform)
  return `${platform} · ${link.repositoryPath} · 变更 #${link.number}`
}
