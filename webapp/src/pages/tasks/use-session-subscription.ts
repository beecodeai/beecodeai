/**
 * useSessionSubscription — Session 订阅生命周期 hook
 *
 * 管理 session 的订阅/取消订阅、HTTP 历史加载、gap 检测、终态处理。
 * 从 session-detail.tsx 中提取。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getClient } from '@/services/agent-client'
import type { SessionConfig } from '@/services/session-store'
import { isTerminalSessionStatus, useSessionStore } from '@/services/session-store'
import { subscriptionRegistry } from '@/services/subscription-registry'
import { getIncrementalAnchor } from '@/utils/session-anchor'

interface UseSessionSubscriptionOptions {
  sessionId: string | undefined
  session: SessionConfig | undefined
  taskId: string | undefined
}

/**
 * 管理 session 订阅生命周期。
 *
 * @returns sessionFailed — session 是否已失效（SDK 死亡 / SessionNotFound / WS 错误）
 * @returns messagesLoading — 是否正在 HTTP 加载消息
 * @returns messagesError — 消息加载错误信息，null 表示无错误
 * @returns retryLoad — 重新加载消息的回调
 */
export function useSessionSubscription({
  sessionId,
  session,
  taskId: _taskId,
}: UseSessionSubscriptionOptions): {
  sessionFailed: boolean
  messagesLoading: boolean
  messagesError: string | null
  retryLoad: () => void
} {
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [messagesError, setMessagesError] = useState<string | null>(null)
  const subscribedSidRef = useRef<string | null>(null)

  // ─── 共享的消息加载逻辑（含 loading / error 状态管理）─────────────

  const loadMessages = useCallback(async (sid: string) => {
    const client = getClient()
    if (!client) return
    setMessagesLoading(true)
    setMessagesError(null)
    try {
      const res = await client.session.getMessages({ sessionId: sid })
      const msgs = res && Array.isArray(res.messages) ? res.messages : []
      useSessionStore.getState().setMessages(sid, msgs as unknown[])
      useSessionStore.getState().buildTurns(sid)
    } catch (err) {
      console.error('[SessionDetail] load messages failed:', err)
      setMessagesError(err instanceof Error ? err.message : '加载消息失败')
    } finally {
      setMessagesLoading(false)
    }
  }, [])

  /** 重新加载消息（用户点击重试时调用） */
  const retryLoad = useCallback(() => {
    if (!sessionId) return
    void loadMessages(sessionId)
  }, [sessionId, loadMessages])

  // ─── 页面级生命周期：进入订阅 / 离开取消 / 状态变化 ──────────────

  useEffect(() => {
    if (!sessionId || !session) return

    const sid = sessionId
    const isTerminal = isTerminalSessionStatus(session.status)
    const client = getClient()

    // 终态 → 取消所有订阅（包括从活跃 session 导航过来的旧订阅）
    if (isTerminal) {
      if (client && subscribedSidRef.current) {
        client.unsubscribeSession(subscribedSidRef.current).catch(() => undefined)
        subscriptionRegistry.unregisterSession(subscribedSidRef.current)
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

    // 重置上一个 session 的加载/错误状态
    setMessagesLoading(false)
    setMessagesError(null)

    subscribedSidRef.current = sid

    void (async () => {
      // 1. 如果 store 中没有消息，先 HTTP 加载完整历史
      const store = useSessionStore.getState()
      const hasMessages = store.messages[sid] && store.messages[sid].length > 0
      if (!hasMessages) {
        await loadMessages(sid)
      }

      // 2. 从 store 获取增量定位锚点（uuid 优先，seq 兜底）
      const { lastUUID, lastSeq } = getIncrementalAnchor(sid)
      try {
        const result = await client.subscribeSession(sid, { lastSeq, lastUUID })
        // 竞态保护：订阅完成时已切换到其他 session → 清理本次订阅
        if (subscribedSidRef.current !== sid) {
          client.unsubscribeSession(sid).catch(() => undefined)
          return
        }
        subscriptionRegistry.registerSession(sid)

        // 3. Gap 检测：buffer 截断 vs store 已有数据
        // seq 路径：lastSeq+1 < firstAvailableSeq → 中间有截断丢失
        const seqGap = lastSeq >= 0 && lastSeq + 1 < result.firstAvailableSeq
        // UUID 路径：effectiveLastSeq===-1 表示 lastUUID 在 buffer 中未命中
        const uuidMiss = lastSeq < 0 && lastUUID && result.effectiveLastSeq === -1
        if (seqGap || uuidMiss) {
          console.warn(
            `[SessionDetail] gap detected for ${sid}: lastSeq=${lastSeq} lastUUID=${lastUUID ?? '-'} firstAvailable=${result.firstAvailableSeq}`,
          )
          // 修复竞态：先取消订阅停止 replay → HTTP 重新加载 → 重新订阅
          await client.unsubscribeSession(sid)
          subscriptionRegistry.unregisterSession(sid)

          try {
            const res = await client.session.getMessages({ sessionId: sid })
            const msgs = res && Array.isArray(res.messages) ? res.messages : []
            useSessionStore.getState().setMessages(sid, msgs as unknown[])
            useSessionStore.getState().buildTurns(sid)
          } catch (err) {
            console.error('[SessionDetail] gap refetch failed:', err)
          }

          // 用刷新后的锚点重新订阅
          if (subscribedSidRef.current === sid) {
            const { lastUUID: freshUUID, lastSeq: freshSeq } = getIncrementalAnchor(sid)
            try {
              await client.subscribeSession(sid, { lastSeq: freshSeq, lastUUID: freshUUID })
              if (subscribedSidRef.current === sid) {
                subscriptionRegistry.registerSession(sid)
              }
            } catch (err2) {
              console.error('[SessionDetail] re-subscribe after gap failed:', err2)
            }
          }
        }
      } catch (err) {
        console.error('[SessionDetail] subscribe failed:', err)
        // 仅当仍是当前目标时才清空（避免覆盖新 session 的订阅状态）
        if (subscribedSidRef.current === sid) {
          subscribedSidRef.current = null
        }
      }
    })()
  }, [sessionId, session, session?.status, loadMessages])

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

  return { sessionFailed, messagesLoading, messagesError, retryLoad }
}
