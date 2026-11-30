import { ExternalLink, GitPullRequest, Laptop, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import type {
  PullRequestComputerOption,
  PullRequestExecutionComputer,
  PullRequestMergeResult,
  PullRequestSnapshot,
} from '@/lib/schemas/pull-request'
import type { PullRequestLink } from '@/lib/schemas/task-events'
import { errorText, isSdkError } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import {
  type PullRequestMergeFailure,
  pullRequestProjectionKey,
} from '@/services/pull-request-projection'
import { useTaskStore } from '@/services/task-store'
import { openLink } from '@/utils/open-link'
import {
  ActionPanel,
  buildPullRequestAgentPrompt,
  getPullRequestAction,
  type PullRequestAction,
} from './pull-request-detail-actions'
import { SnapshotView, StateBadge } from './pull-request-detail-content'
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
  getPullRequestAction,
} from './pull-request-detail-actions'

interface PullRequestDetailSheetProps {
  taskId: number
  onAgentAction: (content: string) => Promise<boolean>
  onSnapshotLoaded?: (link: PullRequestLink, snapshot: PullRequestSnapshot) => void
  link: PullRequestLink | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function PullRequestDetailSheet({
  taskId,
  onAgentAction,
  onSnapshotLoaded,
  link,
  open,
  onOpenChange,
}: PullRequestDetailSheetProps) {
  const navigate = useNavigate()
  const [snapshot, setSnapshot] = useState<PullRequestSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<PullRequestErrorPresentation | null>(null)
  const [stale, setStale] = useState(false)
  const [mergeResult, setMergeResult] = useState<PullRequestMergeResult | null>(null)
  const [pendingConfirmation, setPendingConfirmation] = useState(false)
  const [agentSubmitting, setAgentSubmitting] = useState(false)
  const [agentMessage, setAgentMessage] = useState<string | null>(null)
  const [executionComputer, setExecutionComputer] = useState<PullRequestExecutionComputer | null>(
    null,
  )
  const [computerOptions, setComputerOptions] = useState<PullRequestComputerOption[] | null>(null)
  const [computerOptionsLoading, setComputerOptionsLoading] = useState(false)
  const [computerOptionsError, setComputerOptionsError] =
    useState<PullRequestErrorPresentation | null>(null)
  const [pendingComputerAction, setPendingComputerAction] = useState<'view' | 'merge' | null>(null)
  const [chosenComputerId, setChosenComputerId] = useState<number | null>(null)
  const mergingRef = useRef(false)
  const loadingRef = useRef(false)
  const hasSnapshotRef = useRef(false)
  const onSnapshotLoadedRef = useRef(onSnapshotLoaded)

  const beginPullRequestMerge = useTaskStore((state) => state.beginPullRequestMerge)
  const endPullRequestMerge = useTaskStore((state) => state.endPullRequestMerge)
  const recordPullRequestMergeFailure = useTaskStore((state) => state.recordPullRequestMergeFailure)
  // 合并中 / 上次失败原因按 PR 存在全局状态：关闭再打开、刷新都保留。
  const projection = useTaskStore((state) =>
    link ? state.pullRequestStates[pullRequestProjectionKey(link)] : undefined,
  )
  const merging = projection?.merging === true
  const mergeFailure = projection?.mergeFailure

  useEffect(() => {
    onSnapshotLoadedRef.current = onSnapshotLoaded
  }, [onSnapshotLoaded])

  const showComputerSelection = useCallback(
    async (action: 'view' | 'merge') => {
      const client = getClient()
      if (!client) return
      setPendingComputerAction(action)
      setComputerOptionsError(null)
      setComputerOptionsLoading(true)
      try {
        const result = await client.pullRequest.listComputers({ taskId })
        setComputerOptions(result.items)
      } catch (caught) {
        setComputerOptionsError(formatPullRequestError(caught))
      } finally {
        setComputerOptionsLoading(false)
      }
    },
    [taskId],
  )

  const load = useCallback(
    async (computerId?: number, selectionAction: 'view' | 'merge' = 'view') => {
      if (!link || loadingRef.current) return false
      const client = getClient()
      if (!client) {
        setError({
          title: '未连接服务器',
          guidance: '请先恢复服务器连接。',
          diagnostic: null,
          computerName: null,
        })
        return false
      }
      loadingRef.current = true
      setLoading(true)
      setError(null)
      try {
        const next = await client.pullRequest.view({
          taskId: taskId,
          url: link.href,
          ...(computerId === undefined ? {} : { computerId }),
        })
        hasSnapshotRef.current = true
        setSnapshot(next)
        onSnapshotLoadedRef.current?.(link, next)
        setStale(false)
        // 拉最新信息不清掉上次合并失败原因；applyPullRequestState 仅在 merged/closed 时清。
        setPendingConfirmation(false)
        setMergeResult(null)
        setExecutionComputer(next.executionComputer ?? null)
        setComputerOptions(null)
        setComputerOptionsError(null)
        setPendingComputerAction(null)
        setChosenComputerId(
          next.executionComputer?.source === 'explicit_selection' ? (computerId ?? null) : null,
        )
        return true
      } catch (caught) {
        const failedComputer = extractExecutionComputer(caught)
        if (failedComputer) setExecutionComputer(failedComputer)
        if (isComputerSelectionError(caught)) {
          await showComputerSelection(selectionAction)
          return false
        }
        if (hasSnapshotRef.current) setStale(true)
        setError(formatPullRequestError(caught))
        return false
      } finally {
        loadingRef.current = false
        setLoading(false)
      }
    },
    [link, showComputerSelection, taskId],
  )

  useEffect(() => {
    if (open && link) {
      hasSnapshotRef.current = false
      setSnapshot(null)
      setStale(false)
      setMergeResult(null)
      setPendingConfirmation(false)
      setExecutionComputer(null)
      setComputerOptions(null)
      setComputerOptionsError(null)
      setPendingComputerAction(null)
      setChosenComputerId(null)
      void load()
    }
    if (!open) {
      hasSnapshotRef.current = false
      setSnapshot(null)
      setError(null)
      setStale(false)
      setMergeResult(null)
      setPendingConfirmation(false)
      setAgentMessage(null)
      setExecutionComputer(null)
      setComputerOptions(null)
      setPendingComputerAction(null)
      setChosenComputerId(null)
    }
  }, [open, link, load])

  // 投影比本地 snapshot 新（后台合并完成 / 别处更新）时重拉一次，保证抽屉与链接一致；
  // 每个投影版本只对账一次，避免平台最终一致性返回旧 view 时循环。
  const lastReconciledRef = useRef<number | null>(null)
  useEffect(() => {
    if (!open || !link || !snapshot || !projection) return
    if (projection.lastRefreshedAt <= snapshot.lastRefreshedAt) return
    if (lastReconciledRef.current === projection.lastRefreshedAt) return
    lastReconciledRef.current = projection.lastRefreshedAt
    void load()
  }, [open, link, snapshot, projection, load])

  const submitMerge = useCallback(async () => {
    if (!link || mergingRef.current || pendingConfirmation || stale) return
    const client = getClient()
    if (!client) {
      logMerge('failed')
      recordPullRequestMergeFailure(link, {
        message: '未连接服务器',
        uncertain: false,
        computerName: null,
      })
      return
    }
    mergingRef.current = true
    beginPullRequestMerge(link)
    try {
      logMerge('begin')
      const result = await client.pullRequest.merge({
        taskId: taskId,
        url: canonicalLinkUrl(link),
        ...(chosenComputerId === null ? {} : { computerId: chosenComputerId }),
      })
      setSnapshot(result.snapshot)
      onSnapshotLoadedRef.current?.(link, result.snapshot)
      hasSnapshotRef.current = true
      setStale(false)
      setMergeResult(result)
      setExecutionComputer(result.executionComputer)
      logMerge('success')
    } catch (caught) {
      const failedComputer = extractExecutionComputer(caught)
      if (failedComputer) setExecutionComputer(failedComputer)
      if (isComputerSelectionError(caught)) {
        // 需要用户先选执行电脑：本次 begin 的终态，不留下悬空 begin。
        logMerge('needs-computer')
        await showComputerSelection('view')
        return
      }
      handleMergeError(caught, (failure, pending) => {
        logMerge(failure.uncertain ? 'unknown' : 'failed')
        setPendingConfirmation(pending)
        recordPullRequestMergeFailure(link, {
          ...failure,
          computerName: failure.computerName ?? failedComputer?.name ?? null,
        })
      })
    } finally {
      mergingRef.current = false
      endPullRequestMerge(link)
    }
  }, [
    beginPullRequestMerge,
    chosenComputerId,
    endPullRequestMerge,
    link,
    pendingConfirmation,
    recordPullRequestMergeFailure,
    showComputerSelection,
    stale,
    taskId,
  ])

  const selectComputer = useCallback(
    async (computerId: number) => {
      const action = pendingComputerAction
      setChosenComputerId(computerId)
      setComputerOptions(null)
      setLoading(true)
      const loaded = await load(computerId, action ?? 'view')
      if (action === 'merge' && loaded) {
        const client = getClient()
        if (!client || !link) return
        mergingRef.current = true
        beginPullRequestMerge(link)
        try {
          logMerge('begin')
          const result = await client.pullRequest.merge({
            taskId,
            url: canonicalLinkUrl(link),
            computerId,
          })
          setSnapshot(result.snapshot)
          onSnapshotLoadedRef.current?.(link, result.snapshot)
          setStale(false)
          setMergeResult(result)
          setExecutionComputer(result.executionComputer)
          logMerge('success')
        } catch (caught) {
          const failedComputer = extractExecutionComputer(caught)
          if (failedComputer) setExecutionComputer(failedComputer)
          if (isComputerSelectionError(caught)) {
            logMerge('needs-computer')
            await showComputerSelection('merge')
            return
          }
          handleMergeError(caught, (failure, pending) => {
            logMerge(failure.uncertain ? 'unknown' : 'failed')
            setPendingConfirmation(pending)
            recordPullRequestMergeFailure(link, {
              ...failure,
              computerName: failure.computerName ?? failedComputer?.name ?? null,
            })
          })
        } finally {
          mergingRef.current = false
          endPullRequestMerge(link)
        }
      }
    },
    [
      beginPullRequestMerge,
      endPullRequestMerge,
      link,
      load,
      pendingComputerAction,
      recordPullRequestMergeFailure,
      showComputerSelection,
      taskId,
    ],
  )

  const requestAgentAction = useCallback(
    async (action: Exclude<PullRequestAction, 'merge'>) => {
      if (!link || !snapshot || agentSubmitting) return
      setAgentSubmitting(true)
      setAgentMessage(null)
      try {
        const ok = await onAgentAction(buildPullRequestAgentPrompt(action, link, snapshot))
        setAgentMessage(ok ? '已发送到任务讨论' : '评论发送失败')
      } catch {
        setAgentMessage('评论发送失败')
      } finally {
        setAgentSubmitting(false)
      }
    },
    [agentSubmitting, link, onAgentAction, snapshot],
  )

  // open 由父组件受控，外部打开不会触发 vaul 的 onOpenChange，只能用 open prop 观察。
  // close 必须放回 onOpenChange：父组件关闭时会把 key 从 URL 改成 'closed'，组件随即
  // 卸载重挂，旧实例的 [open] effect 不会再以 open=false 跑，记不到 close。
  const loggedOpenRef = useRef(false)
  useEffect(() => {
    if (!open || loggedOpenRef.current) return
    loggedOpenRef.current = true
    console.info('[pull-request] sheet open')
  }, [open])
  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next && loggedOpenRef.current) {
        loggedOpenRef.current = false
        console.info('[pull-request] sheet close')
      }
      onOpenChange(next)
    },
    [onOpenChange],
  )

  const actions = snapshot && !pendingConfirmation ? getPullRequestAction(snapshot) : null
  const selectingComputer =
    computerOptions !== null || computerOptionsLoading || computerOptionsError !== null
  const openComputers = () => {
    handleOpenChange(false)
    navigate('/computers')
  }
  const computerSelectionView = (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className="pb-3 text-sm font-medium">
        {computerOptionsLoading ? '正在获取你的电脑…' : '选择执行电脑'}
      </p>
      {!computerOptionsLoading &&
        (computerOptionsError ? (
          <InitialError
            error={computerOptionsError}
            onRetry={() => void showComputerSelection(pendingComputerAction ?? 'view')}
          />
        ) : computerOptions?.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            还没有你的电脑，
            <button type="button" className="text-primary" onClick={openComputers}>
              去添加一台
            </button>
          </p>
        ) : (
          <>
            <div className="space-y-1.5">
              {computerOptions?.map((computer) => {
                const available = computer.enrolled && computer.reachability === 'online'
                return (
                  <button
                    key={computer.computerId}
                    type="button"
                    disabled={!available || merging}
                    onClick={() => void selectComputer(computer.computerId)}
                    className={`flex min-h-14 w-full items-center gap-3 rounded-xl border px-3.5 text-left transition-colors ${
                      available
                        ? 'border-border bg-background enabled:active:bg-muted/50'
                        : 'border-transparent bg-muted/40 opacity-60'
                    }`}
                  >
                    <Laptop className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-scroll text-[17px] font-semibold leading-6">
                        {computer.name}
                      </span>
                      <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">
                        {!computer.enrolled
                          ? '尚未完成安装'
                          : computer.reachability === 'online'
                            ? computer.recent
                              ? '上次选择 · 在线'
                              : '在线'
                            : '离线'}
                      </span>
                    </span>
                  </button>
                )
              })}
            </div>
            {computerOptions &&
              !computerOptions.some(
                (option) => option.enrolled && option.reachability === 'online',
              ) && (
                <p className="text-sm text-muted-foreground">
                  你的电脑都不在线，
                  <button type="button" className="text-primary" onClick={openComputers}>
                    去启动或添加
                  </button>
                </p>
              )}
          </>
        ))}
    </div>
  )
  const computerSlot =
    !selectingComputer && executionComputer ? (
      <div className="flex items-center gap-1.5 pb-1 text-xs text-muted-foreground">
        <Laptop className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 text-scroll">由 {executionComputer.name} 执行</span>
        {!merging && (
          <button
            type="button"
            className="shrink-0 text-primary"
            onClick={() => void showComputerSelection('view')}
          >
            更换
          </button>
        )}
      </div>
    ) : null
  return (
    <Modal
      open={open}
      onOpenChange={handleOpenChange}
      variant="content"
      // 变更详情是手机内容装进桌面容器：最宽 512，和手机阅读宽度接近。
      className="max-w-lg"
      // 多行标题栏（链接行 + 标题 + 右侧状态/刷新）不居中排。
      titleAlign="start"
      title={
        <span className="block break-words leading-snug">
          {snapshot ? snapshot.title : link ? `变更 #${link.number}` : '变更'}
        </span>
      }
      headerTop={
        <button
          type="button"
          onClick={() => link && void openLink(link.href)}
          aria-label={link ? `${formatLinkIdentity(link)} 访问网页` : undefined}
          className="flex w-full min-w-0 items-center gap-1.5 text-left text-sm text-primary hover:underline md:min-h-10"
        >
          <GitPullRequest className="size-4 shrink-0" aria-hidden="true" />
          {link && (
            <>
              <span className="shrink-0 font-semibold">变更 #{link.number}</span>
              <span aria-hidden="true">·</span>
              <span className="min-w-0 text-scroll" title={link.repositoryPath}>
                {link.repositoryPath}
              </span>
            </>
          )}
          <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
        </button>
      }
      titleAction={
        snapshot ? (
          <div className="flex flex-col items-end gap-1 text-sm">
            <StateBadge snapshot={snapshot} />
            {snapshot.isDraft && <span className="text-xs text-muted-foreground">草稿</span>}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={loading}
              aria-label="刷新平台状态"
              title="刷新平台状态"
              onClick={() => void load()}
              className="size-8 shrink-0 p-0"
            >
              <RefreshCw className={cn('size-4', loading && 'animate-spin')} />
            </Button>
          </div>
        ) : undefined
      }
      description={<span className="sr-only">变更实时状态与操作</span>}
      bodyClassName="px-6 pb-5 pt-1"
      footer={
        selectingComputer ? undefined : (
          <ActionPanel
            mergeAction={Boolean(actions?.merge)}
            agentAction={actions?.agent ?? null}
            warningMerge={Boolean(
              snapshot?.mergeConditions.some(
                (condition) =>
                  condition.action !== 'update' &&
                  (condition.level === 'warning' || condition.level === 'pending'),
              ),
            )}
            mergeDisabled={merging || stale || selectingComputer}
            merging={merging}
            agentSubmitting={agentSubmitting}
            computerSlot={computerSlot}
            onMerge={() => void submitMerge()}
            onAgentAction={(action) => void requestAgentAction(action)}
          />
        )
      }
    >
      {selectingComputer ? (
        computerSelectionView
      ) : (
        <div>
          {loading && !snapshot && <LoadingState />}
          {error && !snapshot && <InitialError error={error} onRetry={() => void load()} />}
          {snapshot && (
            <>
              {stale && error && <StaleNotice error={error} />}
              <SnapshotView snapshot={snapshot} />
            </>
          )}
          {mergeResult && <MergeResultNotice result={mergeResult} />}
          {mergeFailure &&
            (mergeFailure.uncertain ? (
              <div className="mt-4 rounded-xl bg-amber-500/10 px-3 py-2.5 text-sm text-amber-800 dark:text-amber-300">
                <p className="font-medium">合并结果未知</p>
                <p className="mt-1">{mergeFailure.message}</p>
              </div>
            ) : (
              <div className="mt-4 border-t border-destructive/25 pt-3 text-sm text-destructive">
                <p className="font-medium">合并未完成</p>
                <p className="mt-1">{mergeFailure.message}</p>
                {mergeFailure.computerName && (
                  <p className="mt-1 text-xs opacity-80">由 {mergeFailure.computerName} 执行</p>
                )}
              </div>
            ))}
          {agentMessage && <p className="mt-3 text-sm text-muted-foreground">{agentMessage}</p>}
        </div>
      )}
    </Modal>
  )
}

/** 合并打点：每个 begin 都必须落到一个终态（success / failed / unknown / needs-computer）。 */
function logMerge(stage: 'begin' | 'success' | 'failed' | 'unknown' | 'needs-computer'): void {
  console.info(`[pull-request] merge ${stage}`)
}

function handleMergeError(
  caught: unknown,
  apply: (failure: PullRequestMergeFailure, pending: boolean) => void,
): void {
  if (isSdkError(caught) && caught.code === 'OutcomeUnknown') {
    apply({ message: '可能已成功合并，请刷新确认。', uncertain: true, computerName: null }, true)
    return
  }
  if (
    isSdkError(caught) &&
    caught.code === 'PullRequestMergeFailed' &&
    caught.data &&
    typeof caught.data === 'object' &&
    (caught.data as { phase?: unknown }).phase === 'post_view'
  ) {
    const cliSucceeded = extractCliSucceeded(caught.data)
    const diagnostic = extractMergeDiagnostic(caught.data) ?? errorText(caught)
    const cliDiagnostic = extractCliDiagnostic(caught.data)
    const uncertain = cliSucceeded === true
    apply(
      {
        message: `CLI ${cliSucceeded === true ? '已执行成功' : cliSucceeded === false ? `执行失败${cliDiagnostic ? `（${cliDiagnostic}）` : ''}` : '结果未知'}，但平台状态刷新失败：${diagnostic}`,
        uncertain,
        computerName: null,
      },
      uncertain,
    )
    return
  }
  apply(
    {
      message: isSdkError(caught)
        ? (extractMergeDiagnostic(caught.data) ?? errorText(caught))
        : errorText(caught),
      uncertain: false,
      computerName: null,
    },
    false,
  )
}

function isComputerSelectionError(caught: unknown): boolean {
  return (
    isSdkError(caught) &&
    (caught.code === 'PullRequestComputerRequired' ||
      caught.code === 'PullRequestComputerUnavailable')
  )
}

function extractExecutionComputer(caught: unknown): PullRequestExecutionComputer | null {
  if (!isSdkError(caught) || !caught.data || typeof caught.data !== 'object') return null
  const value = (caught.data as { executionComputer?: unknown }).executionComputer
  if (!value || typeof value !== 'object') return null
  const computer = value as Partial<PullRequestExecutionComputer>
  if (
    typeof computer.computerId !== 'number' ||
    typeof computer.name !== 'string' ||
    (computer.mode !== 'session' && computer.mode !== 'global') ||
    typeof computer.source !== 'string'
  )
    return null
  return computer as PullRequestExecutionComputer
}
