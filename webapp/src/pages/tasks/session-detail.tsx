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
import { ChatMessageList } from '@/components/chat/chat-message-list'
import { SessionInfoSheet } from '@/components/chat/session-info-sheet'
import { PageLayout } from '@/components/page-layout'
import { SessionDetailHeader } from '@/components/tasks/session-detail-header'
import { useAgentStore } from '@/services/agent-store'
import { getKnownComputerReachability } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { getProviderModel } from '@/services/provider-manager'
import { useProviderStore } from '@/services/provider-store'
import { useRepoStore } from '@/services/repo-store'
import { deriveSessionPresentation } from '@/services/session-presentation'
import { useSessionStore } from '@/services/session-store'
import { useTaskStore } from '@/services/task-store'
import { SessionConfirmDialogs } from './session-confirm-dialogs'
import {
  SessionActionBar,
  SessionLoadingPage,
  SessionNotFoundPage,
} from './session-detail-page-states'
import { useSessionDetailFacts } from './use-session-detail-facts'
import { useSessionLifecycleActions } from './use-session-lifecycle-actions'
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
  const blocksMap = useSessionStore((s) => s.blocks)
  const sessionsLoaded = useSessionStore((s) =>
    taskId === undefined ? false : s.loadedTaskIds[taskId] === true,
  )
  const sessionsError = useSessionStore((s) =>
    taskId === undefined ? undefined : s.taskErrors[taskId],
  )
  const sessionsLoading = useSessionStore((s) =>
    taskId === undefined ? false : s.loadingTaskIds[taskId] === true,
  )
  const agents = useAgentStore((s) => s.agents)
  const fetchAgents = useAgentStore((s) => s.fetchAgents)
  const providers = useProviderStore((s) => s.providers)
  const repos = useRepoStore((state) => state.repos)
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const fetchProviders = useProviderStore((s) => s.fetchProviders)

  const task = tasks[taskId ?? '']
  const allSessions = sessionMap[taskId ?? ''] ?? []
  const session = allSessions.find((s) => s.id === sessionId)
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

  const [showSessionInfo, setShowSessionInfo] = useState(false)
  const reachability = session
    ? getKnownComputerReachability(session.computerId, computers, session.desiredReason)
    : 'unknown'
  const {
    gitInfo,
    gitStatusMessage,
    contextUsage,
    contextUsageMessage,
    workdirFact,
    resourceFact,
    retryWorkdir,
    retryResource,
  } = useSessionDetailFacts(sessionId, session)
  const lifecycle = useSessionLifecycleActions(sessionId, session?.computerId)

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

  // ─── 404 处理 ─────────────────────────────────────────────────────

  if (!sessionsLoaded) {
    return (
      <SessionLoadingPage
        error={sessionsError}
        loading={sessionsLoading}
        onRetry={() => {
          if (taskId !== undefined) void fetchSessions(taskId)
        }}
      />
    )
  }

  if (!session) {
    return <SessionNotFoundPage onBack={() => navigate(`/home/tasks/${taskId}`)} />
  }

  const presentation = deriveSessionPresentation({
    desiredState: session.desiredState,
    desiredReason: session.desiredReason,
    lastStatus: session.lastStatus,
    lastStatusAt: session.lastStatusAt,
    reachability,
  })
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

      {lifecycle.operationResult && (
        <div className="px-4 py-2 text-xs border-b border-slate-100 bg-white">
          同步操作：
          {lifecycle.operationResult.kind === 'accepted'
            ? 'Server 已接受；以下状态来自刷新后的中心快照'
            : lifecycle.operationResult.kind === 'unknown'
              ? '结果未知；已刷新中心快照，未自动重试'
              : `${lifecycle.operationResult.code}: ${lifecycle.operationResult.message}`}
        </div>
      )}

      {/* 消息列表 */}
      <ChatMessageList
        blocks={blocks}
        expandedBlocks={expandedBlocks}
        isStreaming={isStreaming}
        loading={!sessionsLoaded}
        sessionFailed={sessionFailed}
        loadPhase={loadPhase}
        loadTiming={loadTiming}
        messagesError={messagesError}
        relayState={relayState}
        onRetryLoad={retryLoad}
        onToggleExpand={handleToggleExpand}
      />

      <SessionActionBar
        desiredReason={session.desiredReason}
        presentation={presentation}
        lifecycle={lifecycle}
      />

      <SessionConfirmDialogs
        showInterruptDialog={lifecycle.showInterruptDialog}
        setShowInterruptDialog={lifecycle.setShowInterruptDialog}
        isInterrupting={lifecycle.isInterrupting}
        handleInterrupt={lifecycle.handleInterrupt}
        showCloseDialog={lifecycle.showCloseDialog}
        setShowCloseDialog={lifecycle.setShowCloseDialog}
        isClosing={lifecycle.isClosing}
        handleClose={lifecycle.handleClose}
        showAbandonDialog={lifecycle.showAbandonDialog}
        setShowAbandonDialog={lifecycle.setShowAbandonDialog}
        isAbandoning={lifecycle.isAbandoning}
        handleAbandon={lifecycle.handleAbandon}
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
        presentationState={presentation?.state}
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
