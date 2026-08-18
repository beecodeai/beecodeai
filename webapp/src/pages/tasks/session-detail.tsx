/**
 * SessionDetail — Session 详情页（v4.3 重写）
 *
 * 从 Store 读取 turns 和 isStreaming，不再自己管理 Generator。
 * 页面只做展示，数据统一在 store 和状态机中管理。
 *
 * 订阅逻辑已提取到 useSessionSubscription hook。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { ChatMessageList } from '@/components/chat/chat-message-list'
import { type ResourceFact, SessionInfoSheet } from '@/components/chat/session-info-sheet'
import { PageLayout } from '@/components/page-layout'
import { SessionDetailHeader } from '@/components/tasks/session-detail-header'
import { Button } from '@/components/ui'
import type { GitStatusResult } from '@/lib/schemas/agents-api'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { getProviderModel } from '@/services/provider-manager'
import { useProviderStore } from '@/services/provider-store'
import { useRepoStore } from '@/services/repo-store'
import { deriveResourceFact, deriveWorkdirFact } from '@/services/session-info-facts'
import type { ComputerReachability, SessionOperationResult } from '@/services/session-lifecycle'
import {
  executeSessionLifecycleMutation,
  readComputerReachability,
} from '@/services/session-lifecycle'
import { deriveSessionPresentation } from '@/services/session-presentation'
import { useSessionStatusStore } from '@/services/session-status-store'
import { useSessionStore } from '@/services/session-store'
import { useTaskStore } from '@/services/task-store'
import { SessionConfirmDialogs } from './session-confirm-dialogs'
import { useSessionSubscription } from './use-session-subscription'

// ---------------------------------------------------------------------------
// SessionDetail Page
// ---------------------------------------------------------------------------

import { parsePositiveIdParam, parseTaskIdParam } from '@/utils/task-id'
export function SessionDetail() {
  const navigate = useNavigate()
  const { id: taskIdParam, sessionId: sessionIdParam } = useParams<{
    id: string
    sessionId: string
  }>()
  const taskId = parseTaskIdParam(taskIdParam)
  const sessionId = parsePositiveIdParam(sessionIdParam)

  // 展开/折叠状态
  const [expandedBlocks, setExpandedBlocks] = useState<Set<string>>(new Set())

  // Stores — 选择原始 state，避免 store 方法作为 selector 导致无限重渲染
  const tasks = useTaskStore((s) => s.tasks)
  const fetchTasks = useTaskStore((s) => s.fetchTasks)
  const sessionMap = useSessionStore((s) => s.sessions)
  const fetchSessions = useSessionStore((s) => s.fetchSessions)
  const updateSessionFromApi = useSessionStore((s) => s.updateSessionFromApi)
  const blocksMap = useSessionStore((s) => s.blocks)
  const loading = useSessionStore((s) => s.loading)
  const agents = useAgentStore((s) => s.agents)
  const fetchAgents = useAgentStore((s) => s.fetchAgents)
  const providers = useProviderStore((s) => s.providers)
  const repos = useRepoStore((state) => state.repos)
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const refreshComputerHealth = useComputerStore((state) => state.refreshComputerHealth)
  const fetchProviders = useProviderStore((s) => s.fetchProviders)
  const refreshSessionStatus = useSessionStatusStore((state) => state.refreshSessionStatus)

  const task = tasks[taskId ?? '']
  const allSessions = sessionMap[taskId ?? ''] ?? []
  const session = allSessions.find((s) => s.id === sessionId)
  const sessionStatusEntry = useSessionStatusStore((state) =>
    session ? state.statusBySessionId[session.id] : undefined,
  )
  const computerHealthEntry = useComputerStore((state) =>
    session?.computerId ? state.healthByComputerId[session.computerId] : undefined,
  )
  const blocks = useMemo(
    () => (sessionId === undefined ? [] : (blocksMap[sessionId] ?? [])),
    [blocksMap, sessionId],
  )
  const isStreaming = false

  // 订阅逻辑提取到 hook
  const { sessionFailed, loadPhase, loadTiming, messagesError, relayState, retryLoad } =
    useSessionSubscription({
      sessionId,
      session,
      taskId,
    })

  // 操作/UI 状态
  const [isInterrupting, setIsInterrupting] = useState(false)
  const [isClosing, setIsClosing] = useState(false)
  const [isAbandoning, setIsAbandoning] = useState(false)
  const [showInterruptDialog, setShowInterruptDialog] = useState(false)
  const [showCloseDialog, setShowCloseDialog] = useState(false)
  const [showAbandonDialog, setShowAbandonDialog] = useState(false)
  const [gitInfo, setGitInfo] = useState<Extract<GitStatusResult, { status: 'git' }> | null>(null)
  const [gitStatusMessage, setGitStatusMessage] = useState<string | null>(null)
  const [contextUsage, setContextUsage] = useState<{ used: number; total: number } | null>(null)
  const [contextUsageMessage, setContextUsageMessage] = useState<string | null>(null)
  const [showSessionInfo, setShowSessionInfo] = useState(false)
  const [reachability, setReachability] = useState<ComputerReachability>('unknown')
  const [operationResult, setOperationResult] = useState<SessionOperationResult | null>(null)

  // ─── 初始化 ───────────────────────────────────────────────────────

  useEffect(() => {
    fetchTasks()
    fetchAgents()
    fetchProviders()
    if (computers.length === 0) void fetchComputers()
    if (taskId) fetchSessions(taskId)
  }, [
    computers.length,
    taskId,
    fetchTasks,
    fetchSessions,
    fetchAgents,
    fetchProviders,
    fetchComputers,
  ])

  // ─── 加载 Session 信息（Git 状态、上下文用量） ──────────────────────

  useEffect(() => {
    if (!sessionId || !session?.computerId) return

    const client = getClient()
    if (!client) return

    // 获取 Git 状态
    void (async () => {
      try {
        const result = await client.session.gitStatus({
          sessionId: sessionId,
          computerId: session.computerId,
        })
        setGitInfo(result.status === 'git' ? result : null)
        setGitStatusMessage(result.status === 'error' ? result.message : null)
      } catch (err) {
        console.error('[SessionDetail] Failed to load git status:', err)
      }
    })()

    // 获取上下文用量
    void (async () => {
      try {
        const result = await client.session.getContextUsage({
          sessionId: sessionId,
          computerId: session.computerId,
        })
        if (result.status === 'available' && result.usage) {
          setContextUsage({ used: result.usage.totalTokens, total: result.usage.maxTokens })
          setContextUsageMessage(null)
        } else if (result.status === 'unavailable' && result.message) {
          setContextUsage(null)
          setContextUsageMessage(result.message)
        }
      } catch (err) {
        console.error('[SessionDetail] Failed to load context usage:', err)
      }
    })()
  }, [session?.computerId, sessionId])

  useEffect(() => {
    if (!session) return
    void refreshSessionStatus(session.id)
    void refreshComputerHealth(session.computerId)
  }, [refreshComputerHealth, refreshSessionStatus, session])

  const workdirFact = useMemo(() => deriveWorkdirFact(sessionStatusEntry), [sessionStatusEntry])
  const resourceFact: ResourceFact = session
    ? deriveResourceFact(computerHealthEntry, session.id)
    : { status: 'loading' }

  const retryWorkdir = useCallback(() => {
    if (session) void refreshSessionStatus(session.id)
  }, [refreshSessionStatus, session])

  const retryResource = useCallback(() => {
    if (session) void refreshComputerHealth(session.computerId)
  }, [refreshComputerHealth, session])

  const refreshSessionFacts = useCallback(async () => {
    if (!sessionId) return
    const client = getClient()
    if (!client) return
    updateSessionFromApi(await client.session.get({ sessionId: sessionId }))
  }, [sessionId, updateSessionFromApi])

  const refreshReachability = useCallback(async () => {
    if (!session?.computerId) {
      setReachability('unknown')
      return
    }
    const client = getClient()
    if (!client) {
      setReachability('unknown')
      return
    }
    setReachability(
      await readComputerReachability(() =>
        client.computer.status({ computerId: session.computerId }),
      ),
    )
  }, [session?.computerId])

  useEffect(() => {
    void refreshReachability()
  }, [refreshReachability])

  // ─── Callback handlers (no-ops for read-only mode) ────────────────

  const toggleSetItem = useCallback(
    <T,>(setter: React.Dispatch<React.SetStateAction<Set<T>>>, id: T) => {
      setter((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    },
    [],
  )

  const handleToggleExpand = useCallback(
    (blockId: string) => toggleSetItem(setExpandedBlocks, blockId),
    [toggleSetItem],
  )

  // ─── 中断 / 关闭 / 废弃 Session ────────────────────────────────────

  const handleSessionAction = useCallback(
    async (
      action: 'interrupt' | 'close' | 'abandon',
      setLoading: (v: boolean) => void,
      closeDialog: () => void,
    ) => {
      if (!sessionId) return
      setLoading(true)
      const client = getClient()
      if (!client) {
        toast.error('客户端未连接')
        setLoading(false)
        return
      }
      const result = await executeSessionLifecycleMutation({
        mutate: () => {
          if (action === 'interrupt') return client.session.interrupt({ sessionId: sessionId })
          if (action === 'close') return client.session.close({ sessionId: sessionId })
          return client.session.abandon({ sessionId: sessionId })
        },
        refreshSession: refreshSessionFacts,
        refreshReachability,
      })
      setOperationResult(result)
      closeDialog()
      if (result.kind === 'accepted') toast.success('Server 已接受操作；中心状态已刷新')
      else if (result.kind === 'unknown') toast.error('操作结果未知；已读取中心状态，未自动重试')
      else toast.error(`${result.code}: ${result.message}`)
      setLoading(false)
    },
    [refreshReachability, refreshSessionFacts, sessionId],
  )

  const handleInterrupt = useCallback(
    () => handleSessionAction('interrupt', setIsInterrupting, () => setShowInterruptDialog(false)),
    [handleSessionAction],
  )
  const handleClose = useCallback(
    () => handleSessionAction('close', setIsClosing, () => setShowCloseDialog(false)),
    [handleSessionAction],
  )
  const handleAbandon = useCallback(
    () => handleSessionAction('abandon', setIsAbandoning, () => setShowAbandonDialog(false)),
    [handleSessionAction],
  )

  // ─── 404 处理 ─────────────────────────────────────────────────────

  if (!session && allSessions.length > 0) {
    return (
      <PageLayout>
        <div className="flex items-center px-4 py-3 border-b border-border">
          <Button variant="ghost" size="icon" onClick={() => navigate(`/home/tasks/${taskId}`)}>
            <span className="sr-only">返回</span>←
          </Button>
          <span className="ml-2 font-semibold">会话</span>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
          <p className="text-muted-foreground text-sm">会话不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate(`/home/tasks/${taskId}`)}>
            返回任务
          </Button>
        </div>
      </PageLayout>
    )
  }

  const presentation = session
    ? deriveSessionPresentation({
        desiredState: session.desiredState,
        lastStatus: session.lastStatus,
        lastStatusAt: session.lastStatusAt,
        reachability,
      })
    : null
  const agentConfig = session?.agentId ? agents.find((a) => a.id === session.agentId) : undefined
  const model =
    agentConfig?.providerId !== null && agentConfig !== undefined && providers.length > 0
      ? getProviderModel(agentConfig.providerId, providers)
      : undefined

  return (
    <PageLayout className="bg-muted/30">
      <SessionDetailHeader
        agentId={session?.agentId}
        agentName={agentConfig?.name}
        desiredState={session?.desiredState ?? 'active'}
        desiredReason={session?.desiredReason ?? null}
        lastStatus={session?.lastStatus ?? null}
        lastStatusAt={session?.lastStatusAt ?? null}
        taskTitle={task?.title}
        computerId={session?.computerId}
        reachability={reachability}
        gitInfo={gitInfo}
        contextUsage={contextUsage}
        onClick={() => setShowSessionInfo(true)}
      />

      {operationResult && (
        <div className="px-4 py-2 text-xs border-b border-slate-100 bg-white">
          同步操作：
          {operationResult.kind === 'accepted'
            ? 'Server 已接受；以下状态来自刷新后的中心快照'
            : operationResult.kind === 'unknown'
              ? '结果未知；已刷新中心快照，未自动重试'
              : `${operationResult.code}: ${operationResult.message}`}
        </div>
      )}

      {/* 消息列表 */}
      <ChatMessageList
        blocks={blocks}
        expandedBlocks={expandedBlocks}
        isStreaming={isStreaming}
        loading={loading}
        sessionFailed={sessionFailed}
        loadPhase={loadPhase}
        loadTiming={loadTiming}
        messagesError={messagesError}
        relayState={relayState}
        onRetryLoad={retryLoad}
        onToggleExpand={handleToggleExpand}
      />

      {/* 底部操作栏 - 废弃后不显示，其他状态均显示 */}
      {session?.desiredReason !== 'abandon' && (
        <div
          className="shrink-0 border-t border-border bg-white px-4 py-3 rounded-t-xl shadow-lg"
          style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }}
        >
          <div className="flex gap-3">
            {presentation?.canInterrupt && (
              <Button
                variant="ghost"
                className="flex-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-full"
                onClick={() => setShowInterruptDialog(true)}
                disabled={isInterrupting}
              >
                {isInterrupting ? '中断中...' : '中断会话'}
              </Button>
            )}
            {presentation?.canClose && (
              <Button
                variant="ghost"
                className="flex-1 bg-red-50 hover:bg-red-100 text-red-600 rounded-full"
                onClick={() => setShowCloseDialog(true)}
                disabled={isClosing}
              >
                {isClosing ? '关闭中...' : '关闭 Session'}
              </Button>
            )}
            <Button
              variant="ghost"
              className="flex-1 bg-amber-50 hover:bg-amber-100 text-amber-700 rounded-full"
              onClick={() => setShowAbandonDialog(true)}
              disabled={isAbandoning || !presentation?.canControl}
            >
              {isAbandoning ? '废弃中...' : '废弃 Session'}
            </Button>
          </div>
        </div>
      )}

      <SessionConfirmDialogs
        showInterruptDialog={showInterruptDialog}
        setShowInterruptDialog={setShowInterruptDialog}
        isInterrupting={isInterrupting}
        handleInterrupt={handleInterrupt}
        showCloseDialog={showCloseDialog}
        setShowCloseDialog={setShowCloseDialog}
        isClosing={isClosing}
        handleClose={handleClose}
        showAbandonDialog={showAbandonDialog}
        setShowAbandonDialog={setShowAbandonDialog}
        isAbandoning={isAbandoning}
        handleAbandon={handleAbandon}
      />

      {/* Session 信息面板 */}
      <SessionInfoSheet
        open={showSessionInfo}
        onClose={() => setShowSessionInfo(false)}
        sessionId={sessionId}
        taskTitle={task?.title}
        taskId={taskId}
        repoName={task ? repos.find((repo) => repo.id === task.repoId)?.name : null}
        agentId={session?.agentId}
        agentName={agentConfig?.name}
        taskStatus={task?.status}
        desiredState={session?.desiredState}
        desiredReason={session?.desiredReason}
        lastStatus={session?.lastStatus}
        lastStatusAt={session?.lastStatusAt}
        presentationState={presentation?.badgeState}
        computerName={
          session?.computerId
            ? computers.find((computer) => computer.id === session.computerId)?.name
            : undefined
        }
        computerId={session?.computerId}
        reachability={reachability}
        model={model}
        workdirFact={workdirFact}
        resourceFact={resourceFact}
        onRetryWorkdir={retryWorkdir}
        onRetryResource={retryResource}
        contextUsage={contextUsage}
        contextUsageMessage={contextUsageMessage}
        gitInfo={gitInfo}
        gitStatusMessage={gitStatusMessage}
      />
    </PageLayout>
  )
}
