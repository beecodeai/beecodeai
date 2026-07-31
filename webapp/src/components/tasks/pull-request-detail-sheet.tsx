import {
  CheckCircle2,
  CircleAlert,
  CircleX,
  Clock3,
  ExternalLink,
  GitPullRequest,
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
  PullRequestMergeCondition,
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
  if (snapshot.state !== 'open' || snapshot.merge_state === 'terminal') return []
  const actions: PullRequestAction[] = snapshot.mergeable ? ['merge'] : []
  for (const condition of snapshot.merge_conditions) {
    if (condition.action && !actions.includes(condition.action)) actions.push(condition.action)
  }
  return actions
}

export function buildPullRequestAgentPrompt(
  action: Exclude<PullRequestAction, 'merge'>,
  link: PullRequestLink,
  snapshot: PullRequestSnapshot,
  executorAgentId: string,
): string {
  const mention = `[@${executorAgentId}](mention://agent/${executorAgentId})`
  const details = snapshot.merge_conditions
    .filter((condition) => condition.action === action)
    .map((condition) => condition.text)
    .join('；')
  const fallback = `平台状态为 ${snapshot.merge_state}`
  return `${mention} 请处理 ${canonicalLinkUrl(link)}：${details || fallback}。请定位原因、完成处理并更新 PR/MR。`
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
  const succeeded = (data as { cli_succeeded?: unknown }).cli_succeeded
  return typeof succeeded === 'boolean' ? succeeded : null
}

function extractCliDiagnostic(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const diagnostic = (data as { cli_diagnostic?: unknown }).cli_diagnostic
  return typeof diagnostic === 'string' && diagnostic.length > 0 ? diagnostic : null
}

function platformName(value: unknown): string {
  if (value === 'github') return 'GitHub'
  if (value === 'gitlab') return 'GitLab'
  if (value === 'gitee') return 'Gitee'
  return '平台'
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
  if (data.reason === 'invalid_output') {
    return {
      title: `${platform} 返回了无法识别的结果`,
      guidance: '请升级平台工具后重试。',
      diagnostic,
    }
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
  const [stale, setStale] = useState(false)
  const [merging, setMerging] = useState(false)
  const [mergeResult, setMergeResult] = useState<PullRequestMergeResult | null>(null)
  const [mergeError, setMergeError] = useState<string | null>(null)
  const [pendingConfirmation, setPendingConfirmation] = useState(false)
  const [agentSubmitting, setAgentSubmitting] = useState(false)
  const [agentMessage, setAgentMessage] = useState<string | null>(null)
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
      setPendingConfirmation(false)
    } catch (caught) {
      if (hasSnapshotRef.current) setStale(true)
      setError(formatPullRequestError(caught))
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
      setPendingConfirmation(false)
      void load()
    }
    if (!open) {
      hasSnapshotRef.current = false
      setSnapshot(null)
      setError(null)
      setStale(false)
      setMergeResult(null)
      setMergeError(null)
      setPendingConfirmation(false)
      setAgentMessage(null)
    }
  }, [open, link, load])

  const submitMerge = useCallback(async () => {
    if (!link || mergingRef.current || pendingConfirmation || stale) return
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
        if (cliSucceeded) setPendingConfirmation(true)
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
  }, [link, pendingConfirmation, stale, taskId])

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

  const actions = snapshot && !pendingConfirmation ? getPullRequestActions(snapshot) : []
  const kind = link?.platform === 'gitlab' ? 'MR' : 'PR'
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent>
        <DrawerHeader className="space-y-1 text-left">
          <div className="flex items-center gap-2">
            <DrawerTitle className="min-w-0 flex-1">
              <button
                type="button"
                onClick={() => link && void openLink(link.href)}
                aria-label={link ? `${formatLinkIdentity(link)} 在浏览器打开` : undefined}
                className="flex w-full min-w-0 items-center gap-1.5 text-left text-primary hover:underline"
              >
                <GitPullRequest className="size-4 shrink-0" aria-hidden="true" />
                {link && <span className="truncate">{formatLinkIdentity(link)}</span>}
                <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
              </button>
            </DrawerTitle>
            {snapshot && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={loading}
                aria-label="刷新平台状态"
                onClick={() => void load()}
              >
                <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />
              </Button>
            )}
          </div>
          <DrawerDescription className="sr-only">PR/MR 实时状态与操作</DrawerDescription>
        </DrawerHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-5">
          {loading && !snapshot && <LoadingState />}
          {error && !snapshot && <InitialError error={error} onRetry={() => void load()} />}
          {snapshot && (
            <>
              {stale && error && <StaleNotice error={error} />}
              <SnapshotView snapshot={snapshot} />
            </>
          )}
          {mergeResult && <MergeResultNotice result={mergeResult} />}
          {mergeError && (
            <div className="mt-4 border-t border-destructive/25 pt-3 text-sm text-destructive">
              <p className="font-medium">
                {pendingConfirmation ? '合并结果待平台确认' : '合并未完成'}
              </p>
              <p className="mt-1">{mergeError}</p>
            </div>
          )}
          {agentMessage && <p className="mt-3 text-sm text-muted-foreground">{agentMessage}</p>}
        </div>

        <ActionPanel
          actions={actions}
          kind={kind}
          warningMerge={Boolean(
            snapshot?.merge_conditions.some(
              (condition) => condition.level === 'warning' || condition.level === 'pending',
            ),
          )}
          mergeDisabled={merging || stale}
          executorAgentId={executorAgentId}
          merging={merging}
          agentSubmitting={agentSubmitting}
          onMerge={() => void submitMerge()}
          onAgentAction={(action) => void requestAgentAction(action)}
        />
      </DrawerContent>
    </Drawer>
  )
}

function ActionPanel({
  actions,
  kind,
  warningMerge,
  mergeDisabled,
  executorAgentId,
  merging,
  agentSubmitting,
  onMerge,
  onAgentAction,
}: {
  actions: PullRequestAction[]
  kind: 'PR' | 'MR'
  warningMerge: boolean
  mergeDisabled: boolean
  executorAgentId: string | null
  merging: boolean
  agentSubmitting: boolean
  onMerge: () => void
  onAgentAction: (action: Exclude<PullRequestAction, 'merge'>) => void
}) {
  if (actions.length === 0) return null
  const labels: Record<Exclude<PullRequestAction, 'merge'>, string> = {
    update: `让 Agent 更新 ${kind}`,
    fix_ci: '让 Agent 修复 CI',
    resolve_conflict: '让 Agent 解决冲突',
    handle: '让 Agent 处理',
  }
  return (
    <section className="shrink-0 space-y-2 border-t bg-background px-4 py-3">
      {actions.map((action) =>
        action === 'merge' ? (
          <Button
            key={action}
            className={
              warningMerge ? 'w-full bg-amber-500 text-white hover:bg-amber-600' : 'w-full'
            }
            disabled={mergeDisabled}
            onClick={onMerge}
          >
            {merging ? (
              <Loader2 className="mr-2 size-4 animate-spin" />
            ) : warningMerge ? (
              <CircleAlert className="mr-2 size-4" />
            ) : null}
            {merging
              ? '正在合并并确认平台状态…'
              : warningMerge
                ? `仍然合并 ${kind}`
                : `合并 ${kind}`}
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

function SnapshotView({ snapshot }: { snapshot: PullRequestSnapshot }) {
  const terminal = snapshot.state === 'merged' || snapshot.state === 'closed'
  return (
    <div className="min-w-0 space-y-4 text-sm">
      <section className="space-y-2">
        <div className="flex items-center gap-2">
          <StateBadge snapshot={snapshot} />
          {snapshot.is_draft && <span className="text-xs text-muted-foreground">Draft</span>}
        </div>
        <h2 className="break-words text-lg font-semibold leading-snug">{snapshot.title}</h2>
        <BranchSummary snapshot={snapshot} />
        <p className="text-xs text-muted-foreground">
          {snapshot.author ? `@${snapshot.author} · ` : ''}
          {new Date(snapshot.updated_at).toLocaleString()}
        </p>
      </section>

      {!terminal && (
        <section className="space-y-3 border-t pt-4">
          <div className="flex items-center gap-2 font-medium">
            <MergeStateIcon state={snapshot.merge_state} />
            <span>{mergeStateText(snapshot.merge_state)}</span>
          </div>
          {snapshot.merge_conditions.length > 0 && (
            <ul className="space-y-2">
              {snapshot.merge_conditions.map((condition) => (
                <ConditionRow
                  key={`${condition.level}:${condition.text}:${condition.url ?? ''}:${condition.action ?? ''}`}
                  condition={condition}
                />
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}

function StateBadge({ snapshot }: { snapshot: PullRequestSnapshot }) {
  if (snapshot.state === 'merged')
    return <span className="font-medium text-violet-600">已合并</span>
  if (snapshot.state === 'closed')
    return <span className="font-medium text-muted-foreground">已关闭</span>
  return <span className="font-medium text-emerald-600">进行中</span>
}

function BranchSummary({ snapshot }: { snapshot: PullRequestSnapshot }) {
  return (
    <div role="group" className="flex min-w-0 items-baseline gap-1.5 text-sm" aria-label="分支信息">
      <span className="shrink-0 font-semibold">{snapshot.base.label}</span>
      <span className="shrink-0 text-muted-foreground">←</span>
      <span className="min-w-0 truncate text-muted-foreground" title={snapshot.head.label}>
        {snapshot.head.label}
      </span>
      <span className="shrink-0 text-muted-foreground">·</span>
      <span className="shrink-0 font-mono text-xs text-muted-foreground" title={snapshot.head.sha}>
        {snapshot.head.sha.slice(0, 7)}
      </span>
    </div>
  )
}

function ConditionRow({ condition }: { condition: PullRequestMergeCondition }) {
  const content = (
    <>
      <ConditionIcon level={condition.level} />
      <span className="min-w-0 break-words">{condition.text}</span>
    </>
  )
  return (
    <li>
      {condition.url ? (
        <a
          href={condition.url}
          onClick={(event) => {
            event.preventDefault()
            void openLink(condition.url as string)
          }}
          className="flex items-start gap-2 text-foreground hover:text-primary"
        >
          {content}
        </a>
      ) : (
        <div className="flex items-start gap-2">{content}</div>
      )}
    </li>
  )
}

function mergeStateText(state: PullRequestSnapshot['merge_state']): string {
  if (state === 'mergeable') return '可以合并'
  if (state === 'checking') return '正在检查是否可合并'
  if (state === 'blocked') return '暂不可合并'
  if (state === 'conflict') return '存在合并冲突'
  if (state === 'terminal') return '已结束'
  return '状态未知'
}

function MergeStateIcon({ state }: { state: PullRequestSnapshot['merge_state'] }) {
  if (state === 'mergeable') return <CheckCircle2 className="size-4 text-emerald-600" />
  if (state === 'checking') return <Loader2 className="size-4 animate-spin text-muted-foreground" />
  if (state === 'blocked' || state === 'conflict')
    return <CircleAlert className="size-4 text-amber-600" />
  return <CircleX className="size-4 text-muted-foreground" />
}

function ConditionIcon({ level }: { level: PullRequestMergeCondition['level'] }) {
  if (level === 'success')
    return <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
  if (level === 'pending')
    return <Clock3 className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
  if (level === 'warning') return <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
  return <CircleX className="mt-0.5 size-4 shrink-0 text-destructive" />
}

function InitialError({
  error,
  onRetry,
}: {
  error: PullRequestErrorPresentation
  onRetry: () => void
}) {
  return (
    <div className="space-y-3 border-t border-destructive/25 pt-4 text-sm">
      <p className="font-medium text-destructive">{error.title}</p>
      {error.guidance && <p className="text-muted-foreground">{error.guidance}</p>}
      {error.diagnostic && <Diagnostic text={error.diagnostic} />}
      <Button size="sm" variant="outline" onClick={onRetry}>
        重试
      </Button>
    </div>
  )
}

function StaleNotice({ error }: { error: PullRequestErrorPresentation }) {
  return (
    <div className="mb-4 border-b border-amber-300 pb-3 text-sm text-amber-800 dark:text-amber-300">
      <p className="font-medium">刷新失败，当前显示的是上次结果</p>
      <p className="mt-1">{error.title}</p>
      {error.guidance && <p className="mt-1">{error.guidance}</p>}
      {error.diagnostic && <Diagnostic text={error.diagnostic} />}
    </div>
  )
}

function MergeResultNotice({ result }: { result: PullRequestMergeResult }) {
  const merged = result.outcome === 'merged'
  return (
    <div className={`mt-4 border-t pt-3 text-sm ${merged ? 'text-emerald-700' : 'text-amber-800'}`}>
      <p className="font-medium">{merged ? '平台已确认合并' : '平台未确认合并'}</p>
      <p>CLI {result.cli_succeeded ? '执行成功' : '执行失败'}</p>
      {mergeFailureText(result.cli_failure_reason) && (
        <p className="mt-1">{mergeFailureText(result.cli_failure_reason)}</p>
      )}
      {result.diagnostic && <Diagnostic text={result.diagnostic} />}
    </div>
  )
}

function Diagnostic({ text }: { text: string }) {
  return (
    <details className="mt-2 text-xs text-muted-foreground">
      <summary>查看技术诊断</summary>
      <p className="mt-1 break-words font-mono">{text}</p>
    </details>
  )
}

function LoadingState() {
  return (
    <div className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" /> 正在查询平台最新状态…
    </div>
  )
}

function formatLinkIdentity(link: PullRequestLink): string {
  const platform = platformName(link.platform)
  const marker = link.platform === 'gitlab' ? '!' : '#'
  return `${platform} · ${link.repository_path} ${marker}${link.number}`
}
