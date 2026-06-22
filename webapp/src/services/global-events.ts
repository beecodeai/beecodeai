/**
 * Global Event 分发器 (v4.3 三类事件模型)
 *
 * Daemon 通过 WebSocket global-event 帧推送 3 种全局通知：
 *  - task.created: 新 task 创建 → 加入 taskStore + 立即 subscribe-task
 *  - session.created: 新 session 创建 → 加入 sessionStore + 立即 subscribe-session
 *  - session.updated: session 字段变化 → 更新 sessionStore + 终态时 unsubscribe
 *
 * ws-transport.ts 的 dispatchGlobalEvent 已抽取 `msg.event` 字段。
 *
 * 全局通知不保证可靠性（无序列号），客户端丢失后通过拉快照恢复。
 */

import { toast } from 'sonner'
import type { GlobalStreamEvent, SessionRow, TaskResponse } from '@/lib/schemas/index.js'
import { getClient } from '@/services/agent-client.js'
import {
  isActiveSessionStatus,
  isTerminalSessionStatus,
  useSessionStore,
} from '@/services/session-store.js'
import { subscriptionRegistry } from '@/services/subscription-registry.js'
import { useTaskStore } from '@/services/task-store.js'

// ---------------------------------------------------------------------------
// 事件处理
// ---------------------------------------------------------------------------

/**
 * 处理 daemon 推送的 global-event 帧。
 *
 * 导出用于测试。生产代码请使用 initGlobalEvents/cleanupGlobalEvents。
 */
export function handleGlobalEvent(event: GlobalStreamEvent | null | undefined): void {
  if (!event || typeof event !== 'object') return
  const type = event.type
  if (!type) return

  switch (type) {
    case 'task.created':
      handleTaskCreated(event.task)
      return
    case 'session.created':
      handleSessionCreated(event.session)
      return
    case 'session.updated':
      handleSessionUpdated(event.session)
      return
    default:
      console.debug('[GlobalEvents] Unknown event type:', type)
  }
}

function handleTaskCreated(task: TaskResponse | undefined): void {
  if (!task?.id) {
    console.warn('[GlobalEvents] task.created missing task')
    return
  }
  // 1. 加入 taskStore
  useTaskStore.getState().addTaskFromApi(task)

  // 2. 异步：立即拉 events + subscribe-task（lastEventId=0 拉全量）
  void (async () => {
    const client = getClient()
    if (!client) {
      console.warn('[GlobalEvents] no client, skip subscribe-task', task.id)
      return
    }
    try {
      const events = await client.task.getEvents({ task_id: task.id })
      useTaskStore.getState().setEventLogs(task.id, events)
      const lastEventId = events.length > 0 ? Math.max(...events.map((e) => e.id)) : 0
      await client.subscribeTask(task.id, { lastEventId })
      subscriptionRegistry.registerTask(task.id, lastEventId)
    } catch (err) {
      console.warn(`[GlobalEvents] task.created subscribe failed for ${task.id}`, err)
    }
  })()
}

function handleSessionCreated(session: SessionRow | undefined): void {
  if (!session?.id) {
    console.warn('[GlobalEvents] session.created missing session')
    return
  }
  // 1. 加入 sessionStore
  useSessionStore.getState().addSessionFromApi(session)

  // 2. 异步：拉历史 messages + subscribe-session
  void (async () => {
    const client = getClient()
    if (!client) {
      console.warn('[GlobalEvents] no client, skip subscribe-session', session.id)
      return
    }
    try {
      const res = await client.session.getMessages({ sessionId: session.id })
      const messages = res && Array.isArray(res.messages) ? res.messages : []
      useSessionStore.getState().setMessages(session.id, messages as unknown[])
      // 计算 turns
      useSessionStore.getState().buildTurns(session.id)
      // 订阅 session（只发 RPC，不创建 Generator）
      await client.subscribeSession(session.id)
      subscriptionRegistry.registerSession(session.id)
    } catch (err) {
      console.warn(`[GlobalEvents] session.created subscribe failed for ${session.id}`, err)
      // 显示错误信息给用户
      toast.error(`Session 订阅失败: ${err instanceof Error ? err.message : '未知错误'}`)
    }
  })()
}

function handleSessionUpdated(session: SessionRow | undefined): void {
  if (!session?.id) {
    console.warn('[GlobalEvents] session.updated missing session')
    return
  }

  // 获取更新前的状态，用于判断是否从终态变为 active
  const state = useSessionStore.getState()
  const sessions = state.sessions ?? {}
  const prevSession = sessions[session.task_id]?.find((s) => s.id === session.id)
  const wasEnded = prevSession && isTerminalSessionStatus(prevSession.status)

  // 1. 更新 sessionStore
  state.updateSessionFromApi(session)

  // 2. 终态时 unsubscribe（保留 messages 历史记录）
  if (isTerminalSessionStatus(session.status)) {
    void (async () => {
      const client = getClient()
      if (!client) return
      try {
        await client.unsubscribeSession(session.id)
        subscriptionRegistry.unregisterSession(session.id)
      } catch (err) {
        console.warn(`[GlobalEvents] session.updated unsubscribe failed for ${session.id}`, err)
      }
    })()
    return
  }

  // 3. 从终态变为 active：重新订阅 + 加载消息
  if (wasEnded && isActiveSessionStatus(session.status)) {
    void (async () => {
      const client = getClient()
      if (!client) {
        console.warn('[GlobalEvents] no client, skip re-subscribe for resumed session', session.id)
        return
      }
      try {
        // 拉历史消息并构建 turns
        const res = await client.session.getMessages({ sessionId: session.id })
        const messages = res && Array.isArray(res.messages) ? res.messages : []
        useSessionStore.getState().setMessages(session.id, messages as unknown[])
        useSessionStore.getState().buildTurns(session.id)
        // 重新订阅 session
        await client.subscribeSession(session.id)
        subscriptionRegistry.registerSession(session.id)
      } catch (err) {
        console.warn(`[GlobalEvents] session.updated re-subscribe failed for ${session.id}`, err)
      }
    })()
  }
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

let _unsub: (() => void) | null = null

/**
 * 注册 global event 监听器。
 * 在 SDK client 初始化后调用。
 */
export function initGlobalEvents(client: {
  onGlobalEvent: (cb: (event: GlobalStreamEvent) => void) => () => void
}): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
  _unsub = client.onGlobalEvent(handleGlobalEvent)
}

/** 清理 global event 监听器。 */
export function cleanupGlobalEvents(): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
}
