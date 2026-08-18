import { ExternalLink, GitPullRequest, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import type { PullRequestMergeResult, PullRequestSnapshot } from '@/lib/schemas/pull-request'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { isSdkError } from '@/lib/sdk/errors'
import { getClient } from '@/services/agent-client'
import { openLink } from '@/utils/open-link'
import {
  ActionPanel,
  buildPullRequestAgentPrompt,
  getPullRequestActions,
  type PullRequestAction,
} from './pull-request-detail-actions'
import { SnapshotView } from './pull-request-detail-content'
import {
  InitialError,
  LoadingState,
  MergeResultNotice,
  StaleNotice,
} from './pull-request-detail-feedback'
import {
  canonicalLinkUrl,
  extractCliDiagnostic,
  extractCliSucceeded,
  extractMergeDiagnostic,
  formatLinkIdentity,
  formatPullRequestError,
  type PullRequestErrorPresentation,
} from './pull-request-detail-utils'

export {
  buildPullRequestAgentPrompt,
  getPullRequestActions,
  type PullRequestAction,
} from './pull-request-detail-actions'

interface PullRequestDetailSheetProps {
  taskId: number
  executorSessionId: number | null
  executorAgentId: number | null
  executorAgentName?: string
  onAgentAction: (content: string) => Promise<boolean>
  onSnapshotLoaded?: (link: PullRequestLink, snapshot: PullRequestSnapshot) => void
  link: PullRequestLink | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function PullRequestDetailSheet({
  taskId,
  executorSessionId,
  executorAgentId,
  executorAgentName,
  onAgentAction,
  onSnapshotLoaded,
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
  const onSnapshotLoadedRef = useRef(onSnapshotLoaded)

  useEffect(() => {
    onSnapshotLoadedRef.current = onSnapshotLoaded
  }, [onSnapshotLoaded])

  const load = useCallback(async () => {
    if (!link || loadingRef.current) return
    if (!executorSessionId) {
      setError({
        title: '没有唯一的执行者 Session',
        guidance: 'PR 操作需要一个未结束的执行者 Session。',
        diagnostic: null,
      })
      return
    }
    const client = getClient()
    if (!client) {
      setError({ title: '未连接 Server', guidance: '请先恢复 Server 连接。', diagnostic: null })
      return
    }
    loadingRef.current = true
    setLoading(true)
    setError(null)
    try {
      const next = await client.pullRequest.view({
        taskId: taskId,
        url: link.href,
      })
      hasSnapshotRef.current = true
      setSnapshot(next)
      onSnapshotLoadedRef.current?.(link, next)
      setStale(false)
      setPendingConfirmation(false)
    } catch (caught) {
      if (hasSnapshotRef.current) setStale(true)
      setError(formatPullRequestError(caught))
    } finally {
      loadingRef.current = false
      setLoading(false)
    }
  }, [executorSessionId, link, taskId])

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
    if (!link || !executorSessionId || mergingRef.current || pendingConfirmation || stale) return
    const client = getClient()
    if (!client) {
      setMergeError('未连接 Server')
      return
    }
    mergingRef.current = true
    setMerging(true)
    setMergeError(null)
    try {
      const result = await client.pullRequest.merge({
        taskId: taskId,
        url: canonicalLinkUrl(link),
      })
      setSnapshot(result.snapshot)
      onSnapshotLoadedRef.current?.(link, result.snapshot)
      hasSnapshotRef.current = true
      setStale(false)
      setMergeResult(result)
    } catch (caught) {
      handleMergeError(caught, setPendingConfirmation, setMergeError)
    } finally {
      mergingRef.current = false
      setMerging(false)
    }
  }, [executorSessionId, link, pendingConfirmation, stale, taskId])

  const requestAgentAction = useCallback(
    async (action: Exclude<PullRequestAction, 'merge'>) => {
      if (!link || !snapshot || !executorAgentId || agentSubmitting) return
      setAgentSubmitting(true)
      setAgentMessage(null)
      try {
        const ok = await onAgentAction(
          buildPullRequestAgentPrompt(
            action,
            link,
            snapshot,
            executorAgentId,
            executorAgentName ?? '已删除 Agent',
          ),
        )
        setAgentMessage(ok ? `已发送给 ${executorAgentName ?? '已删除 Agent'}` : '评论发送失败')
      } catch {
        setAgentMessage('评论发送失败')
      } finally {
        setAgentSubmitting(false)
      }
    },
    [agentSubmitting, executorAgentId, executorAgentName, link, onAgentAction, snapshot],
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
                {link && (
                  <span className="flex min-w-0 flex-1 items-baseline gap-x-1.5">
                    <span className="shrink-0 font-semibold">{link.number}</span>
                    <span aria-hidden="true">·</span>
                    <span className="min-w-0 truncate" title={link.repositoryPath}>
                      {link.repositoryPath}
                    </span>
                  </span>
                )}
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
            snapshot?.mergeConditions.some(
              (condition) =>
                condition.action !== 'update' &&
                (condition.level === 'warning' || condition.level === 'pending'),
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

function handleMergeError(
  caught: unknown,
  setPendingConfirmation: (value: boolean) => void,
  setMergeError: (value: string) => void,
): void {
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
    return
  }
  setMergeError(
    isSdkError(caught)
      ? (extractMergeDiagnostic(caught.data) ?? caught.message)
      : caught instanceof Error
        ? caught.message
        : '合并 PR/MR 失败',
  )
}
