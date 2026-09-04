import { useAgentStore } from '@/services/agent-store.js'
import { DEFAULT_COLLECTION_ID, useCollectionStore } from '@/services/collection-store.js'
import { useComputerStore } from '@/services/computer-store.js'
import { useProviderStore } from '@/services/provider-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'

let refreshOperation: { generation: number; promise: Promise<void> } | null = null
let dataGeneration = 0

function resetStores(): void {
  useComputerStore.setState(useComputerStore.getInitialState(), true)
  useAgentStore.setState(useAgentStore.getInitialState(), true)
  useRepoStore.setState(useRepoStore.getInitialState(), true)
  useCollectionStore.setState(useCollectionStore.getInitialState(), true)
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useTaskStore.setState(useTaskStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
}

async function settleAll(promises: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(promises)
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  )
  if (failure) throw failure.reason
}

async function refresh(): Promise<void> {
  await settleAll([
    useComputerStore.getState().fetchComputers(),
    useAgentStore.getState().fetchAgents({ throwOnError: true }),
    useRepoStore.getState().fetchRepos({ throwOnError: true }),
    useCollectionStore.getState().fetchCollections({ throwOnError: true }),
    useProviderStore.getState().fetchProviders({ throwOnError: true }),
  ])
  const collectionState = useCollectionStore.getState()
  const activeCollection = collectionState.collections.find(
    (collection) => collection.id === collectionState.activeCollectionId,
  )
  const repoIds =
    activeCollection && activeCollection.id !== DEFAULT_COLLECTION_ID
      ? activeCollection.repoIds
      : undefined
  await useTaskStore.getState().refreshTaskLists(repoIds, { throwOnError: true })
  await useSessionStore
    .getState()
    .fetchLatestSessionSummaries(useTaskStore.getState().openTaskIds, { throwOnError: true })
  await settleAll(
    Object.keys(useTaskStore.getState().eventLogs).map((taskId) =>
      useTaskStore.getState().loadTask(Number(taskId), { throwOnError: true }),
    ),
  )
}

export function refreshAppData(): Promise<void> {
  const generation = dataGeneration
  if (refreshOperation?.generation === generation) return refreshOperation.promise
  const previous = refreshOperation?.promise
  const run = async () => {
    if (dataGeneration !== generation) return
    await refresh()
  }
  const operation = previous ? previous.catch(() => undefined).then(run) : run()
  const current = operation.finally(() => {
    if (dataGeneration !== generation) resetStores()
  })
  refreshOperation = { generation, promise: current }
  const clear = () => {
    if (refreshOperation?.promise === current) refreshOperation = null
  }
  void current.then(clear, clear)
  return current
}

export function clearAppData(): void {
  dataGeneration += 1
  resetStores()
}
