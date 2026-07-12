/**
 * useSessionSubscription — Session 订阅生命周期 hook
 *
 * 管理 session 的订阅/取消订阅、HTTP 历史加载、终态处理。
 * 从 session-detail.tsx 中提取。
 *
 * v4.4: loadPhase 区分 HTTP 加载和 WS 订阅两个阶段，附带耗时信息便于排查。
 * v4.5: loadPhase/loadTiming/messagesError 按 sessionId 隔离，根治快速切换时
 *       旧会话 finally 覆盖新会话状态的竞态。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getClient } from '@/services/agent-client'
import type { SessionConfig } from '@/services/session-store'
import { isTerminalSessionStatus, useSessionStore } from '@/services/session-store'
import { subscriptionRegistry } from '@/services/subscription-registry'
import { getIncrementalAnchor } from '@/utils/session-anchor'

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 初始化加载阶段 */
export type LoadPhase = 'idle' | 'http' | 'ws-subscribe' | 'done'

/** 各阶段耗时（ms），用于诊断 */
export interface LoadTiming {
  httpDurationMs?: number
  wsDurationMs?: number
  /** WS 订阅阶段开始时间戳（Date.now()），UI 用此计算实时已等待秒数 */
  wsStartTime?: number
}

interface SessionUIState {
  loadPhase: LoadPhase
  loadTiming: LoadTiming
  messagesError: string | null
}

const DEFAULT_SESSION_STATE: SessionUIState = {
  loadPhase: 'idle',
  loadTiming: {},
  messagesError: null,
}

interface UseSessionSubscriptionOptions {
  sessionId: string | undefined
  session: SessionConfig | undefined
  taskId: string | undefined
}

interface UseSessionSubscriptionResult {
  sessionFailed: boolean
  /** 当前加载阶段 */
  loadPhase: LoadPhase
  /** 各阶段耗时 */
  loadTiming: LoadTiming
  messagesError: string | null
  retryLoad: () => void
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useSessionSubscription({
  sessionId,
  session,
  taskId: _taskId,
}: UseSessionSubscriptionOptions): UseSessionSubscriptionResult {
  // ─── 按 sessionId 隔离的状态 ───────────────────────────────────────
  // 旧会话的 async IIFE 只能写自己的槽位，不会覆盖新会话的状态。
  const [sessionStates, setSessionStates] = useState<Record<string, SessionUIState>>({})

  const updateSessionState = useCallback((sid: string, patch: Partial<SessionUIState>) => {
    setSessionStates((prev) => ({
      ...prev,
      [sid]: { ...DEFAULT_SESSION_STATE, ...prev[sid], ...patch },
    }))
  }, [])

  // 派生当前会话状态 — 不缓存（每个 sessionId 只对应一个状态对象，直接读 Map 即可）
  const currentState: SessionUIState =
    sessionId && sessionStates[sessionId] ? sessionStates[sessionId] : DEFAULT_SESSION_STATE
  const { loadPhase, loadTiming, messagesError } = currentState

  const [retryToken, setRetryToken] = useState(0)
  const subscribedSidRef = useRef<string | null>(null)

  // ─── 共享的消息加载逻辑 ─────────────────────────────────────────

  const loadMessages = useCallback(
    async (sid: string): Promise<number> => {
      const client = getClient()
      if (!client) throw new Error('客户端未连接')
      const t0 = performance.now()
      updateSessionState(sid, { messagesError: null })

      // daemon 默认 limit=50，需自动翻页拉全量（不扩 UI 分页）。
      const seen = new Map<number, unknown>()
      let firstSnapshotSeq = 0
      let beforeSeq: number | undefined
      let totalRows = 0

      for (;;) {
        const res = await client.session.getMessages({ sessionId: sid, beforeSeq })
        const pageRows = res?.messages ?? []
        totalRows += pageRows.length
        if (firstSnapshotSeq === 0) firstSnapshotSeq = res?.snapshotSeq ?? 0
        // 按 seq 去重（翻页锚点正确时无需，兜底异常重叠页不污染 UI）
        for (const r of pageRows) {
          if (!seen.has(r.seq)) seen.set(r.seq, r)
        }
        if (!res?.hasMore || pageRows.length === 0) break
        // store 返回 **seq 升序**，取本页最小 seq 作为下一页 beforeSeq 锚点
        beforeSeq = pageRows[0].seq
      }

      const allRows = [...seen.values()] as Array<{
        seq: number
        contentType: string
        content: unknown
      }>
      // 按 seq 升序排列
      allRows.sort((a, b) => a.seq - b.seq)

      // V4: 所有 row 包装为带 seq 的 envelope
      const events: unknown[] = []
      for (const r of allRows) {
        if (r.contentType === 'user_prompt') {
          events.push({
            _seq: r.seq,
            type: 'user_prompt',
            text: (r.content as { text: string }).text,
          })
        } else if (r.contentType === 'session_terminated') {
          const c = r.content as { reason?: string; code?: string; message?: string }
          const reason = c.reason === 'dead' ? 'dead' : 'closed'
          const err = c.code ? { code: c.code, message: c.message ?? '' } : undefined
          events.push({
            _seq: r.seq,
            type: 'SessionTerminated',
            sessionId: '',
            data: { reason, error: err },
          })
        } else if (r.contentType === 'sdk_message') {
          events.push({ _seq: r.seq, ...(r.content as Record<string, unknown>) })
        } else {
          // Unknown contentType → 保留展示（用 system/unknown_content），避免消息丢失
          events.push({
            _seq: r.seq,
            type: 'system',
            subtype: 'unknown_content',
            contentType: r.contentType,
            content: JSON.stringify(r.content, null, 2),
          })
        }
      }

      useSessionStore.getState().setMessages(sid, events)
      useSessionStore.getState().buildBlocks(sid)
      // 用首包 snapshotSeq 作为订阅锚点 / 去重水位（后续页 snapshot 不覆盖）。
      useSessionStore.getState().setLastSeq(sid, firstSnapshotSeq)
      const elapsed = Math.round(performance.now() - t0)
      console.log(
        `[SessionDetail] HTTP getMessages completed in ${elapsed}ms, ${events.length}/${totalRows} rows, snapshotSeq=${firstSnapshotSeq}`,
      )
      return elapsed
    },
    [updateSessionState],
  )

  /** 重新初始化（用户点击重试时调用，覆盖 HTTP 失败和 WS 订阅失败两种场景） */
  const retryLoad = useCallback(() => {
    if (!sessionId) return
    updateSessionState(sessionId, {
      messagesError: null,
      loadTiming: {},
      loadPhase: 'idle',
    })
    subscribedSidRef.current = null
    setRetryToken((n) => n + 1)
  }, [sessionId, updateSessionState])

  // ─── 页面级生命周期：进入订阅 / 离开取消 / 状态变化 ──────────────

  // biome-ignore lint/correctness/useExhaustiveDependencies: retryToken 是重试触发器
  useEffect(() => {
    if (!sessionId || !session) return

    const sid = sessionId
    const isTerminal = isTerminalSessionStatus(session.status)
    const client = getClient()

    // 终态 → 取消所有订阅（不 return，继续执行 HTTP 加载）
    if (isTerminal) {
      if (client && subscribedSidRef.current) {
        client.unsubscribeSession(subscribedSidRef.current).catch(() => undefined)
        subscriptionRegistry.unregisterSession(subscribedSidRef.current)
        subscribedSidRef.current = null
      }
    } else {
      // 非终态：已订阅同一个 session → 跳过
      if (subscribedSidRef.current === sid) return

      if (!client) return

      // 清理旧的 session 订阅（页面在 session 间导航时）
      if (subscribedSidRef.current) {
        client.unsubscribeSession(subscribedSidRef.current).catch(() => undefined)
        subscriptionRegistry.unregisterSession(subscribedSidRef.current)
      }

      subscribedSidRef.current = sid
    }

    if (!client) return

    void (async () => {
      const timing: LoadTiming = {}

      // ── 阶段 1: HTTP 加载历史（终态和非终态共用）──────────────
      const store = useSessionStore.getState()
      const hasMessages = store.messages[sid] && store.messages[sid].length > 0
      if (!hasMessages) {
        updateSessionState(sid, { loadPhase: 'http' })
        try {
          timing.httpDurationMs = await loadMessages(sid)
        } catch (err) {
          console.error('[SessionDetail] load messages failed:', err)
          updateSessionState(sid, {
            messagesError: err instanceof Error ? err.message : '加载消息失败',
            loadPhase: 'done',
          })
          return
        }
      }

      // ── 终态：只加载历史，不建 WS 订阅 ──────────────────────────
      if (isTerminal) {
        updateSessionState(sid, {
          loadTiming: timing,
          loadPhase: 'done',
        })
        return
      }

      // ── 阶段 2: WS 订阅（仅非终态）─────────────────────────────
      timing.wsStartTime = Date.now()
      updateSessionState(sid, { loadTiming: { ...timing } })
      updateSessionState(sid, { loadPhase: 'ws-subscribe' })
      const wsT0 = performance.now()
      const { lastSeq } = getIncrementalAnchor(sid)
      try {
        await client.subscribeSession(sid, { lastSeq })
        timing.wsDurationMs = Math.round(performance.now() - wsT0)
        console.log(
          `[SessionDetail] WS subscribe completed in ${timing.wsDurationMs}ms, sid=${sid}`,
        )
        // 竞态保护：订阅完成时已切换到其他 session → 清理本次订阅
        if (subscribedSidRef.current !== sid) {
          client.unsubscribeSession(sid).catch(() => undefined)
          return
        }
        subscriptionRegistry.registerSession(sid)
        updateSessionState(sid, { messagesError: null })
      } catch (err) {
        timing.wsDurationMs = Math.round(performance.now() - wsT0)
        console.error(`[SessionDetail] subscribe failed after ${timing.wsDurationMs}ms:`, err)
        updateSessionState(sid, {
          messagesError: '实时连接失败，消息可能不会更新',
        })
        // 仅当仍是当前目标时才清空（避免覆盖新 session 的订阅状态）
        if (subscribedSidRef.current === sid) {
          subscribedSidRef.current = null
        }
      } finally {
        updateSessionState(sid, {
          loadTiming: timing,
          loadPhase: 'done',
        })
      }
    })()
  }, [sessionId, session, session?.status, loadMessages, retryToken])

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

  // ─── 从 session.status 直接派生 sessionFailed ────────────────────

  const sessionFailed = session ? session.status === 'failed' : false

  return { sessionFailed, loadPhase, loadTiming, messagesError, retryLoad }
}
