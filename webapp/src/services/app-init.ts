/**
 * App 初始化 — 仪表盘模式全量加载 (v4.3 三类事件模型)
 *
 * 启动时拉全量历史 + 订阅增量更新：
 *  1. 全局资源：agents / repos / tasks / sessions
 *  2. 对每个 task: 拉全量 events + subscribe-task
 *  3. 对每个 active session: 拉 messages + subscribe-session
 *
 * 实时事件通过全局监听器分发：
 *  - global-event → global-events.ts (3 种全局通知)
 *  - task-event → task-events.ts (8 种业务事件)
 *  - session-event → session-events.ts (SDK 消息 → 派生状态)
 *
 * 局域网环境，数据量不是瓶颈；功能完整性优先。
 */

import { getClient } from '@/services/agent-client.js'
import { useAgentStore } from '@/services/agent-store.js'
import { useCollectionStore } from '@/services/collection-store.js'
import { useProviderStore } from '@/services/provider-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useStageStore } from '@/services/stage-store.js'
import { subscriptionRegistry } from '@/services/subscription-registry.js'
import { useTaskStore } from '@/services/task-store.js'

/**
 * 仪表盘模式启动数据加载 + 订阅。
 *
 * 步骤：
 *  1. fetchAgents / fetchRepos / fetchTasks / fetchAllSessions
 *  2. 对每个 task：拉 events + subscribe-task
 *  3. 对每个 active session：拉 messages + subscribe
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
  ])

  // 2. 对每个 task 拉 events + subscribe-task（按 task 并行）
  const taskIds = Object.keys(useTaskStore.getState().tasks)
  await Promise.all(
    taskIds.map(async (id) => {
      try {
        const events = await client.task.getEvents({ task_id: id })
        useTaskStore.getState().setEventLogs(id, events)
        const lastEventId = events.length > 0 ? Math.max(...events.map((e) => e.id)) : 0
        await client.subscribeTask(id, { lastEventId })
        subscriptionRegistry.registerTask(id, lastEventId)
      } catch (err) {
        console.warn(`initAppData: subscribe task ${id} failed`, err)
      }
    }),
  )

  // 3. 对每个 active session 拉 messages + subscribe-session
  const activeSessions = useSessionStore.getState().getAllActiveSessions()
  await Promise.all(
    activeSessions.map(async (s) => {
      try {
        const res = await client.session.getMessages({ sessionId: s.id })
        const messages = res && Array.isArray(res.messages) ? res.messages : []
        useSessionStore.getState().setMessages(s.id, messages as unknown[])
        // 计算 turns
        useSessionStore.getState().buildTurns(s.id)
        // 订阅 session（只发 RPC，不创建 Generator）
        await client.subscribeSession(s.id)
        subscriptionRegistry.registerSession(s.id)
      } catch (err) {
        console.warn(`initAppData: subscribe session ${s.id} failed`, err)
      }
    }),
  )
}

/**
 * 重新加载所有全局数据 + 订阅。
 * 用于连接恢复后刷新数据。
 */
export async function refreshAppData(): Promise<void> {
  await initAppData()
}
