/**
 * 仪表盘模式启动数据加载 + 订阅（v4.3 三类事件模型）
 *
 * 启动时拉全量历史 + 订阅 task 增量更新：
 *  1. 全局资源：agents / repos / tasks / sessions
 *  2. 对每个 open task: 分批拉 events + subscribe-task
 *
 * 实时事件通过全局监听器分发：
 *  - global-event → global-events.ts (3 种全局通知)
 *  - task-event → task-events.ts (8 种业务事件)
 *  - session-event → session-events.ts (SDK 消息 → 派生状态)
 *
 * 注意：session 订阅改为页面级生命周期管理（进入详情页订阅、离开取消），
 * 不再在启动时全量订阅。详见 session-detail.tsx。
 *
 * 局域网环境，数据量不是瓶颈；功能完整性优先。
 */

import { getClient } from '@/services/agent-client.js'
import { useAgentStore } from '@/services/agent-store.js'
import { useCollectionStore } from '@/services/collection-store.js'
import { useDaemonStore } from '@/services/daemon-store.js'
import { useProviderStore } from '@/services/provider-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useStageStore } from '@/services/stage-store.js'
import { subscriptionRegistry } from '@/services/subscription-registry.js'
import { useTaskStore } from '@/services/task-store.js'

// ---------------------------------------------------------------------------
// 共享 helper
// ---------------------------------------------------------------------------

/** 并发批次大小：每批最多 8 个 task（8 HTTP + 8 WS RPC） */
const SUBSCRIBE_BATCH_SIZE = 8

/**
 * 订阅单个 task：拉 HTTP events + WS subscribe-task + 注册到 registry。
 *
 * 供 initAppData / reconnect-handler / global-events（task.created + reopen）
 * / task-store（reopenTask）等路径复用。
 *
 * @returns lastEventId 订阅水位，失败时返回 null
 */
export async function subscribeAndLoadEvents(taskId: string): Promise<number | null> {
  const client = getClient()
  if (!client) return null
  // 防重复：已注册跳过
  if (subscriptionRegistry.hasTask(taskId)) return null
  try {
    const events = await client.task.getEvents({ task_id: taskId })
    useTaskStore.getState().setEventLogs(taskId, events)
    const lastEventId = events.length > 0 ? Math.max(...events.map((e) => e.id)) : 0
    await client.subscribeTask(taskId, { lastEventId })
    subscriptionRegistry.registerTask(taskId, lastEventId)
    return lastEventId
  } catch (err) {
    console.warn(`subscribeAndLoadEvents: task ${taskId} failed`, err)
    return null
  }
}

/**
 * 取消订阅单个 task + 从 registry 移除。
 *
 * 供 handleTaskUpdated（open→closed 检测）/ closeTask action 等路径复用。
 */
export async function unsubscribeAndCleanupTask(taskId: string): Promise<void> {
  const client = getClient()
  if (!client) return
  // 幂等：已退订跳过
  if (!subscriptionRegistry.hasTask(taskId)) return
  try {
    await client.unsubscribeTask(taskId)
    subscriptionRegistry.unregisterTask(taskId)
  } catch (err) {
    console.warn(`unsubscribeAndCleanupTask: ${taskId} failed`, err)
  }
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

/**
 * 仪表盘模式启动数据加载 + 订阅。
 *
 * 步骤：
 *  1. fetchAgents / fetchRepos / fetchTasks / fetchAllSessions
 *  2. 只对 open task 分批拉 events + subscribe-task（closed task 跳过）
 *
 * 注意：session 订阅改为页面级生命周期管理（进入详情页订阅、离开取消），
 * 不再在启动时全量订阅。详见 session-detail.tsx。
 *
 * 失败的子任务用 warn 跳过，不阻塞整体启动。
 *
 * @throws Error 如果 SDK client 未初始化
 */
export async function initAppData(): Promise<void> {
  const client = getClient()
  if (!client) {
    throw new Error('SDK client 未初始化，请先连接 daemon')
  }

  // 1. 全局资源并行拉
  await Promise.all([
    useAgentStore.getState().fetchAgents(),
    useRepoStore.getState().fetchRepos(),
    useTaskStore.getState().fetchTasks(),
    useSessionStore.getState().fetchAllSessions(),
    useCollectionStore.getState().fetchCollections(),
    useProviderStore.getState().fetchProviders(),
    useStageStore.getState().fetchStages(),
    useDaemonStore.getState().fetchDaemonInfo(),
  ])

  // 2. 只对 open task 分批拉 events + subscribe-task
  const allTasks = useTaskStore.getState().tasks
  const allIds = Object.keys(allTasks)
  const openIds = allIds.filter((id) => allTasks[id].status !== 'closed')

  for (let i = 0; i < openIds.length; i += SUBSCRIBE_BATCH_SIZE) {
    const batch = openIds.slice(i, i + SUBSCRIBE_BATCH_SIZE)
    await Promise.all(batch.map((id) => subscribeAndLoadEvents(id)))
  }

  // 3. Session 消息改为按需加载（进入详情页时），不再启动时全量订阅
}

/**
 * 重新加载所有全局数据 + 订阅。
 * 用于连接恢复后刷新数据。
 */
export async function refreshAppData(): Promise<void> {
  await initAppData()
}
