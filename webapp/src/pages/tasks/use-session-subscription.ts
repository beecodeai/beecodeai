/**
 * useSessionSubscription — Session 订阅生命周期 hook
 *
 * 管理 session 的订阅/取消订阅、HTTP 历史加载、gap 检测、终态处理。
 * 从 session-detail.tsx 中提取。
 */
import { useEffect, useRef, useState } from 'react'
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
 */
export function useSessionSubscription({
  sessionId,
  session,
  taskId,
}: UseSessionSubscriptionOptions): { sessionFailed: boolean } {
  const [sessionFailed, setSessionFailed] = useState(false)
  const subscribedSidRef = useRef<string | null>(null)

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
        // 竞态保护：订阅完成时已切换到其他 session → 清理本次订阅
        if (subscribedSidRef.current !== sid) {
          client.unsubscribeSession(sid).catch(() => undefined)
          return
        }
        subscriptionRegistry.registerSession(sid)

        // 3. Gap 检测：buffer 截断 vs store 已有数据
        // seq 路径：lastSeq+1 < firstAvailableSeq → 中间有截断丢失
        const seqGap = lastSeq >= 0 && lastSeq + 1 < result.firstAvailableSeq
        // UUID 路径：effectiveLastSeq===-1 表示 lastUUID 在 buffer 中未命中（已截断）
        const uuidMiss = lastSeq < 0 && lastUUID && result.effectiveLastSeq === -1
        if (seqGap || uuidMiss) {
          console.warn(
            `[SessionDetail] gap detected for ${sid}: lastSeq=${lastSeq} lastUUID=${lastUUID ?? '-'} firstAvailable=${result.firstAvailableSeq}`,
          )
          // 重新 HTTP 加载完整历史补齐 gap
          const res = await client.session.getMessages({ sessionId: sid })
          const msgs = res && Array.isArray(res.messages) ? res.messages : []
          useSessionStore.getState().setMessages(sid, msgs as unknown[])
          useSessionStore.getState().buildTurns(sid)
        }
      } catch (err) {
        console.error('[SessionDetail] subscribe failed:', err)
        // 仅当仍是当前目标时才清空（避免覆盖新 session 的订阅状态）
        if (subscribedSidRef.current === sid) {
          subscribedSidRef.current = null
        }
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

  return { sessionFailed }
}
