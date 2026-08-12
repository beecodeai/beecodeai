/** Dashboard bootstrap from central HTTP snapshots. */
import { getClient } from '@/services/agent-client.js'
import { useAgentStore } from '@/services/agent-store.js'
import { useCollectionStore } from '@/services/collection-store.js'
import { useProviderStore } from '@/services/provider-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'

export async function initAppData(): Promise<void> {
  if (!getClient()) throw new Error('SDK client 未初始化，请先连接 Server')
  await Promise.all([
    useAgentStore.getState().fetchAgents(),
    useRepoStore.getState().fetchRepos(),
    useTaskStore.getState().fetchTasks(),
    useSessionStore.getState().fetchAllSessions(),
    useCollectionStore.getState().fetchCollections(),
    useProviderStore.getState().fetchProviders(),
  ])
  const taskIds = Object.keys(useTaskStore.getState().tasks)
  await Promise.all(taskIds.map((taskId) => useTaskStore.getState().loadTask(taskId)))
}

export async function refreshAppData(): Promise<void> {
  await initAppData()
}
