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
 * lastEventId（task）/ lastSeq（session）增量起点由 webapp 本地记录的水位提供，
 * daemon 据此从 store 兜底重放，所以：
 *  - task: 用 registry 里的 lastEventId 精确增量重放
 *  - session: 用 sessionStore 本地记录的 lastSeq 续订（daemon replay `seq > lastSeq`）
 */

import type { ConnectionStatus } from '@/lib/sdk/index.js'
import { getClient } from '@/services/agent-client.js'
import { subscribeAndLoadEvents, unsubscribeAndCleanupTask } from '@/services/app-init.js'
import { useSessionStore } from '@/services/session-store.js'
import { subscriptionRegistry } from '@/services/subscription-registry.js'
import { useTaskStore } from '@/services/task-store.js'
import { getIncrementalAnchor } from '@/utils/session-anchor.js'

const SUBSCRIBE_BATCH_SIZE = 8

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

    // 1. 重新订阅已注册的 open task（closed task 跳过，不需要实时推送）
    const allTasks = useTaskStore.getState().tasks
    const taskSubs = subscriptionRegistry
      .getTaskSubscriptions()
      .filter(({ taskId }) => allTasks[taskId]?.status !== 'closed')
    for (let i = 0; i < taskSubs.length; i += SUBSCRIBE_BATCH_SIZE) {
      const batch = taskSubs.slice(i, i + SUBSCRIBE_BATCH_SIZE)
      await Promise.all(
        batch.map(async ({ taskId, lastEventId }) => {
          try {
            await client.subscribeTask(taskId, { lastEventId })
            console.debug(`[Reconnect] re-subscribed task ${taskId} (lastEventId=${lastEventId})`)
          } catch (err) {
            console.warn(`[Reconnect] subscribe task ${taskId} failed`, err)
          }
        }),
      )
    }

    // 2. 重新订阅所有已注册 session（带增量锚点，使用本地记录的 lastSeq 续订）
    const sessionIds = subscriptionRegistry.getSessionSubscriptions()
    await Promise.all(
      sessionIds.map(async (sid) => {
        try {
          const { lastSeq } = getIncrementalAnchor(sid)
          await client.subscribeSession(sid, { lastSeq })
          console.debug(`[Reconnect] re-subscribed session ${sid} (lastSeq=${lastSeq})`)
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

  // 发现新 task：未在 registry 中的 open task 需要拉 events + subscribe
  const afterFetchTasks = useTaskStore.getState().tasks
  const allTaskIds = Object.keys(afterFetchTasks)
  const newTaskIds = allTaskIds.filter((id) => !subscriptionRegistry.hasTask(id))
  const newOpenIds = newTaskIds.filter((id) => afterFetchTasks[id]?.status !== 'closed')
  for (let i = 0; i < newOpenIds.length; i += SUBSCRIBE_BATCH_SIZE) {
    const batch = newOpenIds.slice(i, i + SUBSCRIBE_BATCH_SIZE)
    await Promise.all(batch.map((id) => subscribeAndLoadEvents(id)))
  }

  // 清理：退订断联期间由 open 变 closed 的已订阅 task
  // （resubscribeAll 用的是 store 旧数据过滤，断联期间 close 的 task 会被漏掉重新订阅；
  //  此时 store 已刷新，清理仍为 closed 的 registry 条目）
  const closedSubscribed = subscriptionRegistry
    .getTaskSubscriptions()
    .filter(({ taskId }) => afterFetchTasks[taskId]?.status === 'closed')
  for (let i = 0; i < closedSubscribed.length; i += SUBSCRIBE_BATCH_SIZE) {
    const batch = closedSubscribed.slice(i, i + SUBSCRIBE_BATCH_SIZE)
    await Promise.all(batch.map(({ taskId }) => unsubscribeAndCleanupTask(taskId)))
  }

  // 发现新 session：只记录到 registry 不自动订阅（页面级按需订阅）
  // 当前已订阅的 session（registry 中）已在上述步骤中重新订阅
}
