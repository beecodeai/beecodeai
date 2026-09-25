import { useAgentStore } from '@/services/agent-store.js'
import {
  DEFAULT_COLLECTION_ID,
  MINE_COLLECTION_ID,
  useCollectionStore,
} from '@/services/collection-store.js'
import { useComputerStore } from '@/services/computer-store.js'
import { useProviderStore } from '@/services/provider-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'
import { useUserStore } from '@/services/user-store.js'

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
  useUserStore.setState(useUserStore.getInitialState(), true)
}

async function settleAll(promises: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(promises)
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  )
  if (failure) throw failure.reason
}

async function refresh(generation: number): Promise<void> {
  const options = {
    throwOnError: true,
    shouldCommit: () => dataGeneration === generation,
  }
  await settleAll([
    useComputerStore.getState().fetchComputers(options),
    useAgentStore.getState().fetchAgents(options),
    useRepoStore.getState().fetchRepos(options),
    useCollectionStore.getState().fetchCollections(options),
    useProviderStore.getState().fetchProviders(options),
    useUserStore.getState().fetchUsers(options),
  ])
  if (!options.shouldCommit()) return
  const collectionState = useCollectionStore.getState()
  const activeCollection = collectionState.collections.find(
    (collection) => collection.id === collectionState.activeCollectionId,
  )
  const repoIds =
    activeCollection && activeCollection.id !== DEFAULT_COLLECTION_ID
      ? activeCollection.repoIds
      : undefined
  const filter = activeCollection?.id === MINE_COLLECTION_ID ? ('mine' as const) : undefined
  await useTaskStore.getState().refreshTaskLists(repoIds, filter ? { ...options, filter } : options)
  if (!options.shouldCommit()) return
  await useSessionStore
    .getState()
    .fetchLatestSessionSummaries(useTaskStore.getState().openTaskIds, options)
  if (!options.shouldCommit()) return
  await settleAll(
    Object.keys(useTaskStore.getState().eventLogs).map((taskId) =>
      useTaskStore.getState().loadTask(Number(taskId), options),
    ),
  )
}

export function refreshAppData(): Promise<void> {
  const generation = dataGeneration
  if (refreshOperation?.generation === generation) return refreshOperation.promise
  const current = refresh(generation)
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
