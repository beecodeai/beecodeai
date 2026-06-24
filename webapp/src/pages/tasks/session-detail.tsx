/**
 * SessionDetail — Session 详情页（v4.3 重写）
 *
 * 从 Store 读取 turns 和 isStreaming，不再自己管理 Generator。
 * 页面只做展示，数据统一在 store 和状态机中管理。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { ChatMessageList } from '@/components/chat/chat-message-list'
import { SessionInfoSheet } from '@/components/chat/session-info-sheet'
import { PageLayout } from '@/components/page-layout'
import { SessionDetailHeader } from '@/components/tasks/session-detail-header'
import { Button } from '@/components/ui'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { GitInfo } from '@/lib/schemas/agents-rest'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { getProviderModel } from '@/services/provider-manager'
import { useProviderStore } from '@/services/provider-store'
import { isTerminalSessionStatus, useSessionStore } from '@/services/session-store'
import { subscriptionRegistry } from '@/services/subscription-registry'
import { useTaskStore } from '@/services/task-store'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** 从 store 的 messages 中获取增量定位锚点（uuid 优先于 seq） */
function getIncrementalAnchor(sessionId: string): { lastUUID?: string; lastSeq: number } {
  const messages = useSessionStore.getState().messages[sessionId]
  if (!messages || messages.length === 0) return { lastSeq: -1 }
  const last = messages[messages.length - 1] as Record<string, unknown>
  // UUID 兼容两种来源：WS StreamEvent 在 data.uuid，HTTP SessionMessage 直接有 uuid
  const lastUUID = (last.data as Record<string, unknown>)?.uuid ?? last.uuid
  const lastSeq = (last.seq as number) ?? -1
  return { lastUUID: typeof lastUUID === 'string' ? lastUUID : undefined, lastSeq }
}

// ---------------------------------------------------------------------------
// SessionDetail Page
// ---------------------------------------------------------------------------

export function SessionDetail() {
  const navigate = useNavigate()
  const { id: taskId, sessionId } = useParams<{ id: string; sessionId: string }>()

  // 展开/折叠状态
  const [expandedTurns, setExpandedTurns] = useState<Set<string>>(new Set())
  const [expandedBlocks, setExpandedBlocks] = useState<Set<string>>(new Set())

  // Stores — 选择原始 state，避免 store 方法作为 selector 导致无限重渲染
  const tasks = useTaskStore((s) => s.tasks)
  const fetchTasks = useTaskStore((s) => s.fetchTasks)
  const sessionMap = useSessionStore((s) => s.sessions)
  const fetchSessions = useSessionStore((s) => s.fetchSessions)
  const turnsMap = useSessionStore((s) => s.turns)
  const loading = useSessionStore((s) => s.loading)

  const task = tasks[taskId ?? '']
  const allSessions = sessionMap[taskId ?? ''] ?? []
  const session = allSessions.find((s) => s.id === sessionId)

  // 从原始 state 派生 turns 和 isStreaming，useMemo 保持引用稳定
  const turns = useMemo(() => turnsMap[sessionId ?? ''] ?? [], [turnsMap, sessionId])
  const isStreaming = useMemo(() => {
    return session?.status === 'turn-running'
  }, [session?.status])

  // Session 失效状态（SDK 死亡 / SessionNotFound / WS 错误）
  const [sessionFailed, setSessionFailed] = useState(false)

  // 操作状态
  const [isInterrupting, setIsInterrupting] = useState(false)
  const [isClosing, setIsClosing] = useState(false)
  const [showInterruptDialog, setShowInterruptDialog] = useState(false)
  const [showCloseDialog, setShowCloseDialog] = useState(false)

  // Session 信息状态
  const [gitInfo, setGitInfo] = useState<GitInfo | null>(null)
  const [contextUsage, setContextUsage] = useState<{ used: number; total: number } | null>(null)
  const [showSessionInfo, setShowSessionInfo] = useState(false)
  // 获取 agents 用于查找 providerId
  const agents = useAgentStore((s) => s.agents)
  const fetchAgents = useAgentStore((s) => s.fetchAgents)
  const providers = useProviderStore((s) => s.providers)
  const fetchProviders = useProviderStore((s) => s.fetchProviders)

  // ─── 初始化 ───────────────────────────────────────────────────────

  useEffect(() => {
    fetchTasks()
    fetchAgents()
    fetchProviders()
    if (taskId) fetchSessions(taskId)
  }, [taskId, fetchTasks, fetchSessions, fetchAgents, fetchProviders])

  // ─── 加载 Session 信息（Git 状态、上下文用量） ──────────────────────

  useEffect(() => {
    if (!sessionId) return

    const client = getClient()
    if (!client) return

    // 获取 Git 状态
    void (async () => {
      try {
        const result = await client.session.gitStatus({ session_id: sessionId })
        setGitInfo(result.gitInfo)
      } catch (err) {
        console.error('[SessionDetail] Failed to load git status:', err)
      }
    })()

    // 获取上下文用量
    void (async () => {
      try {
        const result = await client.session.getContextUsage({ session_id: sessionId })
        if (result) {
          setContextUsage({ used: result.totalTokens, total: result.maxTokens })
        }
      } catch (err) {
        console.error('[SessionDetail] Failed to load context usage:', err)
      }
    })()
  }, [sessionId])

  // ─── 页面级生命周期：进入订阅 / 离开取消 / 状态变化 ──────────────

  const subscribedSidRef = useRef<string | null>(null)

  useEffect(() => {
    if (!sessionId || !session) return

    const sid = sessionId
    const isTerminal = isTerminalSessionStatus(session.status)
    const client = getClient()

    // 终态 → 取消订阅
    if (isTerminal) {
      if (subscribedSidRef.current === sid && client) {
        client.unsubscribeSession(sid).catch(() => undefined)
        subscriptionRegistry.unregisterSession(sid)
        subscribedSidRef.current = null
      }
      return
    }

    // 已订阅同一个 session → 跳过
    if (subscribedSidRef.current === sid) return

    if (!client) return

    // 清理旧的 session 订阅（页面在 session 间导航时）
    if (subscribedSidRef.current) {
      client.unsubscribeSession(subscribedSidRef.current).catch(() => undefined)
      subscriptionRegistry.unregisterSession(subscribedSidRef.current)
    }

    subscribedSidRef.current = sid

    void (async () => {
      // 1. 如果 store 中没有消息，先 HTTP 加载完整历史
      const store = useSessionStore.getState()
      const hasMessages = store.messages[sid] && store.messages[sid].length > 0
      if (!hasMessages) {
        try {
          const res = await client.session.getMessages({ sessionId: sid })
          const msgs = res && Array.isArray(res.messages) ? res.messages : []
          useSessionStore.getState().setMessages(sid, msgs as unknown[])
          useSessionStore.getState().buildTurns(sid)
        } catch (err) {
          console.error('[SessionDetail] load messages failed:', err)
        }
      }

      // 2. 从 store 获取增量定位锚点（uuid 优先，seq 兜底）
      const { lastUUID, lastSeq } = getIncrementalAnchor(sid)
      try {
        const result = await client.subscribeSession(sid, { lastSeq, lastUUID })
        subscriptionRegistry.registerSession(sid)

        // 3. Gap 检测：buffer 截断导致 lastSeq+1 < firstAvailableSeq
        if (lastSeq >= 0 && lastSeq + 1 < result.firstAvailableSeq) {
          console.warn(
            `[SessionDetail] gap detected for ${sid}: lastSeq=${lastSeq}, firstAvailable=${result.firstAvailableSeq}`,
          )
          // 重新 HTTP 加载完整历史补齐 gap
          const res = await client.session.getMessages({ sessionId: sid })
          const msgs = res && Array.isArray(res.messages) ? res.messages : []
          useSessionStore.getState().setMessages(sid, msgs as unknown[])
          useSessionStore.getState().buildTurns(sid)
        }
      } catch (err) {
        console.error('[SessionDetail] subscribe failed:', err)
        subscribedSidRef.current = null
      }
    })()
  }, [sessionId, session, session?.status])

  // 组件卸载时取消订阅
  useEffect(() => {
    return () => {
      const sid = subscribedSidRef.current
      if (!sid) return
      const c = getClient()
      if (c) {
        c.unsubscribeSession(sid).catch(() => undefined)
        subscriptionRegistry.unregisterSession(sid)
      }
      subscribedSidRef.current = null
    }
  }, [])

  // ─── 监听 SessionTerminated 事件 ──────────────────────────────────

  useEffect(() => {
    if (!sessionId) return

    // 检查 session 是否已经结束
    const currentSession = useSessionStore
      .getState()
      .sessions[taskId ?? '']?.find((s) => s.id === sessionId)
    if (currentSession && isTerminalSessionStatus(currentSession.status)) {
      setSessionFailed(currentSession.status === 'failed')
    }
  }, [sessionId, taskId])

  // ─── Callback handlers (no-ops for read-only mode) ────────────────

  const handleToggleTurn = useCallback((turnId: string) => {
    setExpandedTurns((prev) => {
      const next = new Set(prev)
      if (next.has(turnId)) {
        next.delete(turnId)
      } else {
        next.add(turnId)
      }
      return next
    })
  }, [])

  const handleToggleExpand = useCallback((blockId: string) => {
    setExpandedBlocks((prev) => {
      const next = new Set(prev)
      if (next.has(blockId)) {
        next.delete(blockId)
      } else {
        next.add(blockId)
      }
      return next
    })
  }, [])

  const noop = useCallback(() => {
    /* placeholder */
  }, [])

  // ─── 中断会话 ──────────────────────────────────────────────────────

  const handleInterrupt = useCallback(async () => {
    if (!sessionId || isInterrupting) return
    setIsInterrupting(true)
    try {
      const client = getClient()
      if (!client) {
        throw new Error('客户端未连接')
      }
      await client.session.interrupt({ session_id: sessionId })
      setShowInterruptDialog(false)
    } catch (err) {
      console.error('[SessionDetail] interrupt failed:', err)
      toast.error(err instanceof Error ? err.message : '中断会话失败')
    } finally {
      setIsInterrupting(false)
    }
  }, [sessionId, isInterrupting])

  // ─── 关闭 Session ──────────────────────────────────────────────────

  const handleClose = useCallback(async () => {
    if (!sessionId || isClosing) return
    setIsClosing(true)
    try {
      const client = getClient()
      if (!client) {
        throw new Error('客户端未连接')
      }
      await client.session.close({ id: sessionId })
      setShowCloseDialog(false)
    } catch (err) {
      console.error('[SessionDetail] close failed:', err)
      toast.error(err instanceof Error ? err.message : '关闭 Session 失败')
    } finally {
      setIsClosing(false)
    }
  }, [sessionId, isClosing])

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

  const displayStatus = session?.status ?? 'idle'

  // 获取模型名称
  const agentConfig = session?.agentId ? agents.find((a) => a.id === session.agentId) : undefined
  const model =
    agentConfig && providers.length > 0
      ? getProviderModel(agentConfig.providerId, providers)
      : undefined

  return (
    <PageLayout className="bg-muted/30">
      <SessionDetailHeader
        agentId={session?.agentId ?? ''}
        sessionStatus={displayStatus}
        taskTitle={task?.title}
        gitInfo={gitInfo}
        contextUsage={contextUsage}
        onClick={() => setShowSessionInfo(true)}
      />

      {/* 消息列表 */}
      <ChatMessageList
        turns={turns}
        expandedTurns={expandedTurns}
        expandedBlocks={expandedBlocks}
        isStreaming={isStreaming}
        loading={loading}
        sessionFailed={sessionFailed}
        suggestedPrompt={null}
        onToggleTurn={handleToggleTurn}
        onToggleExpand={handleToggleExpand}
        onApprove={noop}
        onDeny={noop}
        onApproveForQuestion={noop}
        onElicitation={noop}
        onUseSuggestedPrompt={noop}
      />

      {/* 底部操作栏 - 卡片式设计（所有非终态状态都显示，包括 turn-error 让用户能强制关闭） */}
      {!isTerminalSessionStatus(displayStatus) && (
        <div className="shrink-0 border-t border-border bg-white px-4 py-3 rounded-t-xl shadow-lg">
          <div className="flex gap-3">
            {displayStatus === 'turn-running' && (
              <Button
                variant="ghost"
                className="flex-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-full"
                onClick={() => setShowInterruptDialog(true)}
                disabled={isInterrupting}
              >
                {isInterrupting ? '中断中...' : '中断会话'}
              </Button>
            )}
            <Button
              variant="ghost"
              className="flex-1 bg-red-50 hover:bg-red-100 text-red-600 rounded-full"
              onClick={() => setShowCloseDialog(true)}
              disabled={isClosing}
            >
              {isClosing ? '关闭中...' : '关闭 Session'}
            </Button>
          </div>
        </div>
      )}

      {/* 中断确认对话框 */}
      <Dialog open={showInterruptDialog} onOpenChange={setShowInterruptDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>中断会话</DialogTitle>
            <DialogDescription>
              确定要中断当前会话吗？中断后 Agent 将停止工作，但 Session
              仍保持打开状态，可以继续发送消息。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex flex-col-reverse sm:flex-row gap-3 mt-4">
            <Button
              variant="ghost"
              className="w-full sm:w-auto bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-full"
              onClick={() => setShowInterruptDialog(false)}
            >
              取消
            </Button>
            <Button
              variant="ghost"
              className="w-full sm:w-auto bg-blue-50 hover:bg-blue-100 text-blue-600 rounded-full"
              onClick={handleInterrupt}
              disabled={isInterrupting}
            >
              {isInterrupting ? '中断中...' : '确认中断'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 关闭确认对话框 */}
      <Dialog open={showCloseDialog} onOpenChange={setShowCloseDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>关闭 Session</DialogTitle>
            <DialogDescription>
              确定要关闭当前 Session 吗？关闭后 Session 将结束，无法再发送消息。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex flex-col-reverse sm:flex-row gap-3 mt-4">
            <Button
              variant="ghost"
              className="w-full sm:w-auto bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-full"
              onClick={() => setShowCloseDialog(false)}
            >
              取消
            </Button>
            <Button
              variant="ghost"
              className="w-full sm:w-auto bg-red-50 hover:bg-red-100 text-red-600 rounded-full"
              onClick={handleClose}
              disabled={isClosing}
            >
              {isClosing ? '关闭中...' : '确认关闭'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Session 信息面板 */}
      <SessionInfoSheet
        open={showSessionInfo}
        onClose={() => setShowSessionInfo(false)}
        sessionId={sessionId}
        taskTitle={task?.title}
        taskId={taskId}
        agentId={session?.agentId}
        taskStatus={task?.status}
        sessionStatus={displayStatus}
        model={model}
        workdir={session?.workdir}
        contextUsage={contextUsage}
        gitInfo={gitInfo}
      />
    </PageLayout>
  )
}
