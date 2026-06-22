/**
 * 重连恢复处理器 — WS 从非 connected 变为 connected 时自动重新订阅所有 task/session。
 *
 * 触发条件：status 从 'disconnected' / 'reconnecting' → 'connected'，
 * 且不是首次连接（用 _hasConnectedOnce 标记区分）。
 *
 * 重新订阅流程：
 *  1. 从 subscriptionRegistry 拿到所有 task/session 订阅清单
 *  2. 重新发 subscribe-task（带 lastEventId）+ subscribe-session RPC
 *  3. 拉取 task.list + session.list 快照，发现断联期间新建的资源
 *  4. 对新发现的资源自动订阅（global-event 可能在断联期间丢失）
 *
 * lastEventId / lastSeq 都由 daemon 兜底重放，所以：
 *  - task: 用 registry 里的 lastEventId 精确增量重放
 *  - session: 不传 lastSeq/lastUUID（让 daemon 重放全 buffer，2 turn 兜底）
 */

import type { ConnectionStatus } from '@/lib/sdk/index.js'
import { getClient } from '@/services/agent-client.js'
import { useSessionStore } from '@/services/session-store.js'
import { subscriptionRegistry } from '@/services/subscription-registry.js'
import { useTaskStore } from '@/services/task-store.js'

let _lastStatus: ConnectionStatus = 'disconnected'
let _hasConnectedOnce = false
let _unsub: (() => void) | null = null
let _resubscribing = false

/**
 * 初始化重连处理器。
 * 注册 status 监听器，在重连成功时自动重新订阅。
 */
export function initReconnectHandler(client: {
  onStatus: (cb: (status: ConnectionStatus) => void) => () => void
}): void {
  // 防止重复注册
  if (_unsub) {
    _unsub()
    _unsub = null
  }
  _lastStatus = 'disconnected'
  _hasConnectedOnce = false
  _resubscribing = false
  _unsub = client.onStatus(handleStatusChange)
}

/** 清理重连处理器（disconnect 时调用）。 */
export function cleanupReconnectHandler(): void {
  if (_unsub) {
    _unsub()
    _unsub = null
  }
  _lastStatus = 'disconnected'
  _hasConnectedOnce = false
  _resubscribing = false
}

function handleStatusChange(status: ConnectionStatus): void {
  const wasConnected = _lastStatus === 'connected'
  const isNowConnected = status === 'connected'

  if (!wasConnected && isNowConnected) {
    if (_hasConnectedOnce) {
      // 重连成功，触发重新订阅
      void resubscribeAll().catch((err) => {
        console.warn('[Reconnect] resubscribe failed', err)
      })
    }
    _hasConnectedOnce = true
  }
  _lastStatus = status
}

async function resubscribeAll(): Promise<void> {
  if (_resubscribing) {
    console.debug('[Reconnect] already resubscribing, skip')
    return
  }
  _resubscribing = true
  try {
    const client = getClient()
    if (!client) {
      console.warn('[Reconnect] no client, skip resubscribe')
      return
    }

    console.log('[Reconnect] resubscribing all task/session subscriptions')

    // 1. 重新订阅所有已注册 task（精确增量重放）
    const taskSubs = subscriptionRegistry.getTaskSubscriptions()
    await Promise.all(
      taskSubs.map(async ({ taskId, lastEventId }) => {
        try {
          await client.subscribeTask(taskId, { lastEventId })
          console.debug(`[Reconnect] re-subscribed task ${taskId} (lastEventId=${lastEventId})`)
        } catch (err) {
          console.warn(`[Reconnect] subscribe task ${taskId} failed`, err)
        }
      }),
    )

    // 2. 重新订阅所有已注册 session（lastSeq 由 daemon buffer 兜底）
    const sessionIds = subscriptionRegistry.getSessionSubscriptions()
    await Promise.all(
      sessionIds.map(async (sid) => {
        try {
          await client.subscribeSession(sid)
          console.debug(`[Reconnect] re-subscribed session ${sid}`)
        } catch (err) {
          console.warn(`[Reconnect] subscribe session ${sid} failed`, err)
        }
      }),
    )

    // 3. 拉快照发现断联期间新建的资源
    await refreshSnapshotsAndDiscoverNew()
  } finally {
    _resubscribing = false
  }
}

/**
 * 拉 task.list + session.list 快照，发现断联期间新建的资源并自动订阅。
 *
 * global-event 帧不保证可靠（无序列号），断联期间可能丢失 task.created /
 * session.created 通知。这里通过对比 registry 主动发现并订阅。
 */
async function refreshSnapshotsAndDiscoverNew(): Promise<void> {
  const client = getClient()
  if (!client) return

  await Promise.all([
    useTaskStore
      .getState()
      .fetchTasks()
      .catch((err) => {
        console.warn('[Reconnect] fetchTasks failed', err)
      }),
    useSessionStore
      .getState()
      .fetchAllSessions()
      .catch((err) => {
        console.warn('[Reconnect] fetchAllSessions failed', err)
      }),
  ])

  // 发现新 task：未在 registry 中的需要拉 events + subscribe
  const allTaskIds = Object.keys(useTaskStore.getState().tasks)
  const newTaskIds = allTaskIds.filter((id) => !subscriptionRegistry.hasTask(id))
  await Promise.all(
    newTaskIds.map(async (id) => {
      try {
        const events = await client.task.getEvents({ task_id: id })
        useTaskStore.getState().setEventLogs(id, events)
        const lastEventId = events.length > 0 ? Math.max(...events.map((e) => e.id)) : 0
        await client.subscribeTask(id, { lastEventId })
        subscriptionRegistry.registerTask(id, lastEventId)
      } catch (err) {
        console.warn(`[Reconnect] subscribe new task ${id} failed`, err)
      }
    }),
  )

  // 发现新 session：未在 registry 中的 active session 需要 subscribe
  const activeSessions = useSessionStore.getState().getAllActiveSessions()
  const newSessionIds = activeSessions
    .map((s) => s.id)
    .filter((id) => !subscriptionRegistry.hasSession(id))
  await Promise.all(
    newSessionIds.map(async (sid) => {
      try {
        const res = await client.session.getMessages({ sessionId: sid })
        const messages = res && Array.isArray(res.messages) ? res.messages : []
        useSessionStore.getState().setMessages(sid, messages as unknown[])
        // 计算 turns
        useSessionStore.getState().buildTurns(sid)
        // 订阅 session（只发 RPC，不创建 Generator）
        await client.subscribeSession(sid)
        subscriptionRegistry.registerSession(sid)
      } catch (err) {
        console.warn(`[Reconnect] subscribe new session ${sid} failed`, err)
      }
    }),
  )
}
