import { useAgentStore } from '@/services/agent-store.js'
import { useCollectionStore } from '@/services/collection-store.js'
import { useComputerStore } from '@/services/computer-store.js'
import { useProviderStore } from '@/services/provider-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'

const TASK_EVENT_BATCH_SIZE = 8
let refreshPromise: Promise<void> | null = null

async function settleAll(promises: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(promises)
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  )
  if (failure) throw failure.reason
}

async function loadOpenTaskEvents(): Promise<void> {
  const tasks = useTaskStore.getState().tasks
  const openTaskIds = Object.keys(tasks).filter((taskId) => tasks[taskId]?.status !== 'closed')
  for (let index = 0; index < openTaskIds.length; index += TASK_EVENT_BATCH_SIZE) {
    const batch = openTaskIds.slice(index, index + TASK_EVENT_BATCH_SIZE)
    await settleAll(
      batch.map((taskId) =>
        useTaskStore.getState().loadTask(Number(taskId), { throwOnError: true }),
      ),
    )
  }
}

async function refresh(): Promise<void> {
  await settleAll([
    useComputerStore.getState().fetchComputers(),
    useAgentStore.getState().fetchAgents({ throwOnError: true }),
    useRepoStore.getState().fetchRepos({ throwOnError: true }),
    useCollectionStore.getState().fetchCollections({ throwOnError: true }),
    useProviderStore.getState().fetchProviders({ throwOnError: true }),
    useTaskStore.getState().fetchTasks(undefined, { throwOnError: true }),
  ])
  await useSessionStore.getState().fetchAllSessions({
    throwOnError: true,
    taskIds: Object.keys(useTaskStore.getState().tasks).map(Number),
  })
  await loadOpenTaskEvents()
}

export function refreshAppData(): Promise<void> {
  if (refreshPromise) return refreshPromise
  const current = refresh()
  refreshPromise = current
  const clear = () => {
    if (refreshPromise === current) refreshPromise = null
  }
  void current.then(clear, clear)
  return current
}
