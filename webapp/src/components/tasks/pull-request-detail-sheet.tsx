import {
  CheckCircle2,
  CircleAlert,
  CircleX,
  Clock3,
  ExternalLink,
  Loader2,
  RefreshCw,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import type {
  PullRequestCheckStatus,
  PullRequestMergeResult,
  PullRequestSnapshot,
} from '@/lib/schemas/pull-request'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { isSdkError } from '@/lib/sdk/errors'
import { getClient } from '@/services/agent-client'
import { openLink } from '@/utils/open-link'

interface PullRequestDetailSheetProps {
  taskId: string
  executorAgentId: string | null
  onAgentAction: (content: string) => Promise<boolean>
  link: PullRequestLink | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

interface PullRequestErrorPresentation {
  title: string
  guidance: string | null
  diagnostic: string | null
}

export type PullRequestAction = 'merge' | 'update' | 'fix_ci' | 'resolve_conflict' | 'handle'

export function getPullRequestActions(snapshot: PullRequestSnapshot): PullRequestAction[] {
  if (snapshot.state === 'merged' || snapshot.state === 'closed') return []
  if (snapshot.state !== 'open' || snapshot.is_draft) return ['handle']
  if (snapshot.merge_state === 'conflict') return ['resolve_conflict']
  if (
    snapshot.merge_state === 'blocked' ||
    snapshot.merge_state === 'unknown' ||
    snapshot.merge_state === null ||
    snapshot.mergeable !== true
  ) {
    return ['handle']
  }

  const actions: PullRequestAction[] = ['merge']
  if ((snapshot.behind ?? 0) > 0) actions.push('update')
  const hasCiFailure =
    snapshot.merge_state === 'unstable' ||
    snapshot.checks?.some((check) => check.status === 'failed' || check.status === 'cancelled')
  if (hasCiFailure) actions.push('fix_ci')
  return actions
}

export function buildPullRequestAgentPrompt(
  action: Exclude<PullRequestAction, 'merge'>,
  link: PullRequestLink,
  snapshot: PullRequestSnapshot,
  executorAgentId: string,
): string {
  const mention = `[@${executorAgentId}](mention://agent/${executorAgentId})`
  const url = canonicalLinkUrl(link)
  if (action === 'update') {
    return `${mention} 请更新 ${url}；当前落后 base ${snapshot.behind ?? 'unknown'} commits。请 rebase 目标分支、解决可能的冲突并更新 PR/MR。`
  }
  if (action === 'fix_ci') {
    const failedChecks =
      snapshot.checks
        ?.filter((check) => check.status === 'failed' || check.status === 'cancelled')
        .map((check) => check.name) ?? []
    return `${mention} 请修复 ${url} 的 CI；失败 CI：${failedChecks.length > 0 ? failedChecks.join('、') : '平台仅报告 CI 异常，未提供具体检查名'}。请定位根因、修复并更新 PR/MR。`
  }
  if (action === 'resolve_conflict') {
    return `${mention} 请解决 ${url} 的合并冲突；平台实时状态为 conflict。请基于目标分支 rebase、解决冲突并更新 PR/MR。`
  }
  return `${mention} 请处理 ${url} 的合并阻塞；平台实时状态为 ${snapshot.merge_state ?? 'unknown'}，mergeable=${snapshot.mergeable === null ? 'unknown' : String(snapshot.mergeable)}。请查明原因并更新 PR/MR。`
}

function canonicalLinkUrl(link: PullRequestLink): string {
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

function extractMergeDiagnostic(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const diagnostic = (data as { diagnostic?: unknown }).diagnostic
  return typeof diagnostic === 'string' && diagnostic.length > 0 ? diagnostic : null
}

function extractCliSucceeded(data: unknown): boolean | null {
  if (!data || typeof data !== 'object') return null
  const cliSucceeded = (data as { cli_succeeded?: unknown }).cli_succeeded
  return typeof cliSucceeded === 'boolean' ? cliSucceeded : null
}

function extractCliDiagnostic(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const diagnostic = (data as { cli_diagnostic?: unknown }).cli_diagnostic
  return typeof diagnostic === 'string' && diagnostic.length > 0 ? diagnostic : null
}

function platformName(value: unknown): string {
  return value === 'github'
    ? 'GitHub'
    : value === 'gitlab'
      ? 'GitLab'
      : value === 'gitee'
        ? 'Gitee'
        : '平台'
}

function formatPullRequestError(error: unknown): PullRequestErrorPresentation {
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
  if (data.reason === 'invalid_output')
    return {
      title: `${platform} 返回了无法识别的结果`,
      guidance: '请升级平台工具后重试。',
      diagnostic,
    }
  return { title: error.message, guidance: null, diagnostic }
}

function mergeFailureText(reason: PullRequestMergeResult['cli_failure_reason']): string | null {
  if (reason === 'unauthenticated') return '平台登录已失效，请在 daemon 所在设备重新登录'
  if (reason === 'timeout') return '平台命令执行超时'
  if (reason === 'unavailable') return '平台暂时无法访问'
  if (reason === 'invalid_output') return '平台工具返回了无法识别的结果'
  if (reason === 'rejected') return '平台拒绝了本次合并'
  if (reason === 'unknown') return '平台命令执行失败'
  return null
}

const stateText: Record<NonNullable<PullRequestSnapshot['state']>, string> = {
  open: '进行中',
  closed: '已关闭',
  merged: '已合并',
}

const mergeStateText: Record<NonNullable<PullRequestSnapshot['merge_state']>, string> = {
  mergeable: '可合并',
  blocked: '被规则阻止',
  conflict: '存在冲突',
  unstable: 'CI 未通过',
  unknown: '合并状态未知',
}

export function PullRequestDetailSheet({
  taskId,
  executorAgentId,
  onAgentAction,
  link,
  open,
  onOpenChange,
}: PullRequestDetailSheetProps) {
  const [snapshot, setSnapshot] = useState<PullRequestSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<PullRequestErrorPresentation | null>(null)
  const [merging, setMerging] = useState(false)
  const [mergeResult, setMergeResult] = useState<PullRequestMergeResult | null>(null)
  const [mergeError, setMergeError] = useState<string | null>(null)
  const [agentSubmitting, setAgentSubmitting] = useState(false)
  const [agentMessage, setAgentMessage] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  const mergingRef = useRef(false)
  const loadingRef = useRef(false)
  const hasSnapshotRef = useRef(false)

  const load = useCallback(async () => {
    if (!link || loadingRef.current) return
    const client = getClient()
    if (!client) {
      setError({ title: '未连接 daemon', guidance: '请先恢复 daemon 连接。', diagnostic: null })
      return
    }
    loadingRef.current = true
    setLoading(true)
    setError(null)
    try {
      const next = await client.pullRequest.view({ url: link.href })
      hasSnapshotRef.current = true
      setSnapshot(next)
      setStale(false)
    } catch (err) {
      if (hasSnapshotRef.current) setStale(true)
      setError(formatPullRequestError(err))
    } finally {
      loadingRef.current = false
      setLoading(false)
    }
  }, [link])

  useEffect(() => {
    if (open && link) {
      hasSnapshotRef.current = false
      setSnapshot(null)
      setStale(false)
      setMergeResult(null)
      setMergeError(null)
      void load()
    }
    if (!open) {
      hasSnapshotRef.current = false
      setSnapshot(null)
      setError(null)
      setStale(false)
      setMergeResult(null)
      setMergeError(null)
      setAgentMessage(null)
    }
  }, [open, link, load])

  const submitMerge = useCallback(async () => {
    if (!link || mergingRef.current) return
    const client = getClient()
    if (!client) {
      setMergeError('未连接 daemon')
      return
    }
    mergingRef.current = true
    setMerging(true)
    setMergeError(null)
    try {
      const result = await client.pullRequest.merge({
        task_id: taskId,
        url: canonicalLinkUrl(link),
        author_type: 'human',
      })
      setSnapshot(result.snapshot)
      hasSnapshotRef.current = true
      setStale(false)
      setMergeResult(result)
    } catch (caught) {
      if (
        isSdkError(caught) &&
        caught.code === 'PullRequestMergeFailed' &&
        caught.data &&
        typeof caught.data === 'object' &&
        (caught.data as { phase?: unknown }).phase === 'post_view'
      ) {
        const cliSucceeded = extractCliSucceeded(caught.data)
        const diagnostic = extractMergeDiagnostic(caught.data) ?? caught.message
        const cliDiagnostic = extractCliDiagnostic(caught.data)
        setMergeError(
          `CLI ${cliSucceeded === true ? '已执行成功' : cliSucceeded === false ? `执行失败${cliDiagnostic ? `（${cliDiagnostic}）` : ''}` : '结果未知'}，但平台状态刷新失败：${diagnostic}`,
        )
      } else {
        setMergeError(
          isSdkError(caught)
            ? (extractMergeDiagnostic(caught.data) ?? caught.message)
            : caught instanceof Error
              ? caught.message
              : '合并 PR/MR 失败',
        )
      }
    } finally {
      mergingRef.current = false
      setMerging(false)
    }
  }, [link, taskId])

  const requestAgentAction = useCallback(
    async (action: Exclude<PullRequestAction, 'merge'>) => {
      if (!link || !snapshot || !executorAgentId || agentSubmitting) return
      setAgentSubmitting(true)
      setAgentMessage(null)
      try {
        const ok = await onAgentAction(
          buildPullRequestAgentPrompt(action, link, snapshot, executorAgentId),
        )
        setAgentMessage(ok ? `已发送给 ${executorAgentId}` : '评论发送失败')
      } catch {
        setAgentMessage('评论发送失败')
      } finally {
        setAgentSubmitting(false)
      }
    },
    [agentSubmitting, executorAgentId, link, onAgentAction, snapshot],
  )

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[92%]">
        <DrawerHeader className="space-y-1 text-left">
          <DrawerTitle>
            <button
              type="button"
              onClick={() => link && void openLink(link.href)}
              aria-label={link ? `${formatLinkIdentity(link)} 在浏览器打开` : undefined}
              className="flex w-full min-w-0 items-center gap-1.5 text-left hover:text-primary"
            >
              {link && (
                <>
                  <span className="shrink-0">{platformLabel(link.platform)}</span>
                  <span className="min-w-0 truncate text-muted-foreground">
                    {link.repository_path}
                  </span>
                  <span className="shrink-0">{`${link.platform === 'gitlab' ? '!' : '#'}${link.number}`}</span>
                </>
              )}
              <ExternalLink className="size-4 shrink-0" aria-hidden="true" />
            </button>
          </DrawerTitle>
          <DrawerDescription className="sr-only">PR/MR 实时状态与操作</DrawerDescription>
        </DrawerHeader>

        <div className="min-h-48 overflow-y-auto px-4 pb-5">
          {loading && !snapshot && <LoadingState />}
          {error && !snapshot && (
            <div className="space-y-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
              <p className="font-medium text-destructive">{error.title}</p>
              {error.guidance && <p className="text-muted-foreground">{error.guidance}</p>}
              {error.diagnostic && (
                <details className="text-xs text-muted-foreground">
                  <summary>查看技术诊断</summary>
                  <p className="mt-1 break-words font-mono">{error.diagnostic}</p>
                </details>
              )}
              <Button size="sm" variant="outline" onClick={() => void load()}>
                重试
              </Button>
            </div>
          )}
          {snapshot && (
            <>
              <div className="mb-4 flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">
                  {stale
                    ? '当前显示的是上次结果'
                    : snapshot.updated_at === null
                      ? '平台未提供更新时间'
                      : `平台更新 ${new Date(snapshot.updated_at).toLocaleString()}`}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="shrink-0"
                  disabled={loading}
                  aria-label="刷新平台状态"
                  onClick={() => void load()}
                >
                  <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />
                  刷新
                </Button>
              </div>
              {stale && error && (
                <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
                  <p className="font-medium">刷新失败，当前显示的是上次结果</p>
                  <p className="mt-1 break-words">{error.title}</p>
                  {error.guidance && <p className="mt-1 break-words">{error.guidance}</p>}
                  {error.diagnostic && (
                    <details className="mt-2 text-xs">
                      <summary>查看技术诊断</summary>
                      <p className="mt-1 break-words font-mono">{error.diagnostic}</p>
                    </details>
                  )}
                </div>
              )}
              <SnapshotView snapshot={snapshot} />
              <ActionPanel
                actions={getPullRequestActions(snapshot)}
                executorAgentId={executorAgentId}
                merging={merging}
                agentSubmitting={agentSubmitting}
                onMerge={() => void submitMerge()}
                onAgentAction={(action) => void requestAgentAction(action)}
              />
            </>
          )}
          {mergeResult && (
            <div
              className={
                mergeResult.outcome === 'merged'
                  ? 'mt-4 rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800'
                  : 'mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900'
              }
            >
              <p className="font-medium">
                {mergeResult.outcome === 'merged' ? '平台已确认合并' : '平台未确认合并'}
              </p>
              <p>CLI {mergeResult.cli_succeeded ? '执行成功' : '执行失败'}</p>
              {mergeFailureText(mergeResult.cli_failure_reason) && (
                <p className="mt-1">{mergeFailureText(mergeResult.cli_failure_reason)}</p>
              )}
              {mergeResult.diagnostic && (
                <details className="mt-2 text-xs">
                  <summary>查看技术诊断</summary>
                  <p className="mt-1 break-words font-mono">{mergeResult.diagnostic}</p>
                </details>
              )}
            </div>
          )}
          {mergeError && (
            <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
              合并结果：{mergeError}
            </div>
          )}
          {agentMessage && <p className="mt-3 text-sm text-muted-foreground">{agentMessage}</p>}
        </div>
      </DrawerContent>
    </Drawer>
  )
}

function ActionPanel({
  actions,
  executorAgentId,
  merging,
  agentSubmitting,
  onMerge,
  onAgentAction,
}: {
  actions: PullRequestAction[]
  executorAgentId: string | null
  merging: boolean
  agentSubmitting: boolean
  onMerge: () => void
  onAgentAction: (action: Exclude<PullRequestAction, 'merge'>) => void
}) {
  if (actions.length === 0) return null
  const labels: Record<Exclude<PullRequestAction, 'merge'>, string> = {
    update: '让 Agent 更新 PR',
    fix_ci: '让 Agent 修复 CI',
    resolve_conflict: '让 Agent 解决冲突',
    handle: '让 Agent 处理',
  }
  return (
    <section className="mt-5 space-y-2 border-t pt-4">
      {actions.map((action) =>
        action === 'merge' ? (
          <Button key={action} className="w-full" disabled={merging} onClick={onMerge}>
            {merging && <Loader2 className="mr-2 size-4 animate-spin" />}
            {merging ? '正在合并并确认平台状态…' : '合并 PR'}
          </Button>
        ) : (
          <Button
            key={action}
            className="w-full"
            variant="outline"
            disabled={!executorAgentId || agentSubmitting}
            onClick={() => onAgentAction(action)}
          >
            {labels[action]}
          </Button>
        ),
      )}
      {!executorAgentId && actions.some((action) => action !== 'merge') && (
        <p className="text-xs text-muted-foreground">任务未指定执行者，无法发送 Agent action。</p>
      )}
    </section>
  )
}

function formatLinkIdentity(link: PullRequestLink): string {
  const platform = platformLabel(link.platform)
  const marker = link.platform === 'gitlab' ? '!' : '#'
  return `${platform} · ${link.repository_path} ${marker}${link.number}`
}

function platformLabel(platform: string): string {
  if (platform === 'github') return 'GitHub'
  if (platform === 'gitlab') return 'GitLab'
  if (platform === 'gitee') return 'Gitee'
  return platform
}

function LoadingState() {
  return (
    <div className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" /> 正在查询平台最新状态…
    </div>
  )
}

function SnapshotView({ snapshot }: { snapshot: PullRequestSnapshot }) {
  const state = snapshot.state ? stateText[snapshot.state] : '平台未提供状态'
  const terminal = snapshot.state === 'merged' || snapshot.state === 'closed'
  const mergeState = snapshot.merge_state ? mergeStateText[snapshot.merge_state] : null
  return (
    <div className="min-w-0 space-y-5 text-sm">
      <section className="space-y-1">
        <div className="flex items-center gap-2 text-muted-foreground">
          <span>{state}</span>
          {snapshot.is_draft && <span className="rounded bg-muted px-1.5 py-0.5">Draft</span>}
        </div>
        <h2 className="break-words text-base font-semibold">
          {snapshot.title ?? '平台未提供标题'}
        </h2>
        <p className="text-muted-foreground">
          {snapshot.author ? `@${snapshot.author}` : '作者未知'}
        </p>
      </section>

      {terminal ? (
        <section className="space-y-2 rounded-lg border p-3">
          <p className="font-medium">
            {snapshot.state === 'merged' ? '合并已完成' : '该 PR/MR 已关闭'}
          </p>
          <BranchSummary snapshot={snapshot} />
          <TerminalCheckSummary checks={snapshot.checks} />
        </section>
      ) : (
        <>
          <section className="rounded-lg border p-3">
            <div className="flex items-center gap-2 font-medium">
              <MergeIcon state={snapshot.merge_state} />
              {mergeState ?? '合并状态未提供'}
            </div>
            {snapshot.behind !== null && snapshot.behind > 0 && (
              <p className="mt-2 text-amber-700 dark:text-amber-400">
                落后 base {snapshot.behind} commits
              </p>
            )}
            {snapshot.behind === null && (
              <p className="mt-2 text-amber-700 dark:text-amber-400">平台未能确认与 base 的差异</p>
            )}
            <BranchSummary snapshot={snapshot} />
          </section>

          <section className="min-w-0 space-y-2">
            <h3 className="font-medium">CI 检查</h3>
            {snapshot.checks === null && (
              <p className="text-muted-foreground">平台未提供检查信息</p>
            )}
            {snapshot.checks?.length === 0 && <p className="text-muted-foreground">暂无 CI 检查</p>}
            {snapshot.checks?.map((check) => (
              <a
                key={`${check.name}:${check.details_url ?? ''}`}
                href={check.details_url ?? undefined}
                onClick={(event) => {
                  if (!check.details_url) return
                  event.preventDefault()
                  void openLink(check.details_url)
                }}
                className="flex min-w-0 items-start gap-2 text-foreground"
              >
                <CheckIcon status={check.status} />
                <span className="min-w-0 break-words">{check.name}</span>
              </a>
            ))}
          </section>

          <section className="border-t pt-4 text-muted-foreground">
            <p className="text-xs">审查</p>
            <p className="break-words text-foreground">
              {snapshot.review_decision ?? '平台未提供'}
            </p>
          </section>
        </>
      )}
    </div>
  )
}

function BranchSummary({ snapshot }: { snapshot: PullRequestSnapshot }) {
  if (!snapshot.head || !snapshot.base) return null
  return (
    <div className="mt-2 min-w-0 text-muted-foreground">
      <p className="break-words">
        {snapshot.head.label} → {snapshot.base.label}
      </p>
      {snapshot.head.sha && (
        <p className="mt-1 truncate font-mono text-xs" title={snapshot.head.sha}>
          {snapshot.head.sha}
        </p>
      )}
    </div>
  )
}

function TerminalCheckSummary({ checks }: { checks: PullRequestSnapshot['checks'] }) {
  if (!checks || checks.length === 0) return null
  const failed = checks.filter(
    (check) => check.status === 'failed' || check.status === 'cancelled',
  ).length
  const pending = checks.filter((check) => check.status === 'pending').length
  if (failed > 0) return <p className="text-amber-700 dark:text-amber-400">CI 有 {failed} 项异常</p>
  if (pending > 0) return <p className="text-muted-foreground">CI 有 {pending} 项未完成</p>
  return <p className="text-muted-foreground">CI 已通过</p>
}

function MergeIcon({ state }: { state: PullRequestSnapshot['merge_state'] }) {
  if (state === 'mergeable') return <CheckCircle2 className="size-4 text-emerald-600" />
  if (state === 'conflict' || state === 'blocked' || state === 'unstable') {
    return <CircleAlert className="size-4 text-amber-600" />
  }
  return <CircleX className="size-4 text-muted-foreground" />
}

function CheckIcon({ status }: { status: PullRequestCheckStatus }) {
  if (status === 'passed') return <CheckCircle2 className="size-4 text-emerald-600" />
  if (status === 'pending') return <Clock3 className="size-4 text-amber-600" />
  if (status === 'failed' || status === 'cancelled')
    return <CircleX className="size-4 text-destructive" />
  return <CircleAlert className="size-4 text-muted-foreground" />
}
