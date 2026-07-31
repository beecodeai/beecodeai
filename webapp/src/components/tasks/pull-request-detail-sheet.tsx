import { CheckCircle2, CircleAlert, CircleX, Clock3, ExternalLink, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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

export type PullRequestAction = 'merge' | 'update' | 'fix_ci' | 'resolve_conflict' | 'handle'

export function getPullRequestActions(snapshot: PullRequestSnapshot): PullRequestAction[] {
  if (snapshot.state === 'merged' || snapshot.state === 'closed') return []
  if (snapshot.merge_state === 'conflict') return ['resolve_conflict']
  if (
    snapshot.merge_state === 'blocked' ||
    snapshot.merge_state === 'unknown' ||
    snapshot.merge_state === null ||
    snapshot.mergeable !== true ||
    snapshot.behind === null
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
  const [error, setError] = useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [merging, setMerging] = useState(false)
  const [mergeResult, setMergeResult] = useState<PullRequestMergeResult | null>(null)
  const [mergeError, setMergeError] = useState<string | null>(null)
  const [agentSubmitting, setAgentSubmitting] = useState(false)
  const [agentMessage, setAgentMessage] = useState<string | null>(null)
  const mergingRef = useRef(false)

  const load = useCallback(async () => {
    if (!link) return
    const client = getClient()
    if (!client) {
      setError('未连接 daemon')
      return
    }
    setLoading(true)
    setError(null)
    setMergeResult(null)
    setMergeError(null)
    try {
      setSnapshot(await client.pullRequest.view({ url: link.href }))
    } catch (err) {
      setSnapshot(null)
      setError(err instanceof Error ? err.message : '读取 PR/MR 失败')
    } finally {
      setLoading(false)
    }
  }, [link])

  useEffect(() => {
    if (open && link) void load()
    if (!open) {
      setSnapshot(null)
      setError(null)
      setConfirmOpen(false)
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
      setMergeResult(result)
      setConfirmOpen(false)
    } catch (caught) {
      if (isSdkError(caught) && caught.code === 'PullRequestAuditFailed') {
        const cliSucceeded = extractCliSucceeded(caught.data)
        const diagnostic = extractMergeDiagnostic(caught.data) ?? caught.message
        setMergeError(
          `CLI ${cliSucceeded === true ? '已执行成功' : cliSucceeded === false ? '执行失败' : '结果未知'}，但平台状态刷新失败：${diagnostic}`,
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
      setConfirmOpen(false)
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
              className="inline-flex items-center gap-1 text-left hover:text-primary"
            >
              {link && formatLinkIdentity(link)}{' '}
              <ExternalLink className="size-4" aria-label="在浏览器打开" />
            </button>
          </DrawerTitle>
          <DrawerDescription className="sr-only">PR/MR 实时状态与操作</DrawerDescription>
        </DrawerHeader>

        <div className="min-h-48 overflow-y-auto px-4 pb-5">
          {loading && <LoadingState />}
          {error && (
            <div className="space-y-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
              <p className="text-destructive">{error}</p>
              <Button size="sm" variant="outline" onClick={() => void load()}>
                重试
              </Button>
            </div>
          )}
          {snapshot && (
            <>
              <SnapshotView snapshot={snapshot} />
              <ActionPanel
                actions={getPullRequestActions(snapshot)}
                executorAgentId={executorAgentId}
                merging={merging}
                agentSubmitting={agentSubmitting}
                onMerge={() => setConfirmOpen(true)}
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
              {mergeResult.diagnostic && <p className="mt-1">{mergeResult.diagnostic}</p>}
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

      <Dialog open={confirmOpen} onOpenChange={(next) => !merging && setConfirmOpen(next)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>确认合并 PR/MR</DialogTitle>
            <DialogDescription>
              将合并 {link ? formatLinkIdentity(link) : ''}
              {snapshot?.head && snapshot.base
                ? `（${snapshot.head.label} → ${snapshot.base.label}）`
                : ''}
              。此操作不会改变任务阶段。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={merging} onClick={() => setConfirmOpen(false)}>
              取消
            </Button>
            <Button disabled={merging} onClick={() => void submitMerge()}>
              {merging && <Loader2 className="mr-2 size-4 animate-spin" />}
              确认合并
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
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
            合并 PR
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
  const platform =
    link.platform === 'github' ? 'GitHub' : link.platform === 'gitlab' ? 'GitLab' : link.platform
  const marker = link.platform === 'gitlab' ? '!' : '#'
  return `${platform} · ${link.repository_path} ${marker}${link.number}`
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
  const mergeState = snapshot.merge_state ? mergeStateText[snapshot.merge_state] : null
  return (
    <div className="space-y-5 text-sm">
      <section className="space-y-1">
        <div className="flex items-center gap-2 text-muted-foreground">
          <span>{state}</span>
          {snapshot.is_draft && <span className="rounded bg-muted px-1.5 py-0.5">Draft</span>}
        </div>
        <h2 className="text-base font-semibold">{snapshot.title ?? '平台未提供标题'}</h2>
        <p className="text-muted-foreground">
          {snapshot.author ? `@${snapshot.author}` : '作者未知'}
        </p>
      </section>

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
        {snapshot.head && snapshot.base && (
          <p className="mt-2 text-muted-foreground">
            {snapshot.head.label} → {snapshot.base.label}
            {snapshot.head.sha && (
              <span className="ml-2 font-mono text-xs">{snapshot.head.sha.slice(0, 8)}</span>
            )}
          </p>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="font-medium">CI 检查</h3>
        {snapshot.checks === null && <p className="text-muted-foreground">平台未提供检查信息</p>}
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
            className="flex items-center gap-2 text-foreground"
          >
            <CheckIcon status={check.status} />
            <span>{check.name}</span>
          </a>
        ))}
      </section>

      <section className="grid grid-cols-2 gap-3 border-t pt-4 text-muted-foreground">
        <div>
          <p className="text-xs">审查</p>
          <p className="text-foreground">{snapshot.review_decision ?? '平台未提供'}</p>
        </div>
        <div>
          <p className="text-xs">更新时间</p>
          <p className="text-foreground">
            {snapshot.updated_at === null
              ? '平台未提供'
              : new Date(snapshot.updated_at).toLocaleString()}
          </p>
        </div>
      </section>
    </div>
  )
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
