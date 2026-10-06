import { useAgentStore } from '@/services/agent-store.js'
import { useCollectionStore } from '@/services/collection-store.js'
import { useComputerStore } from '@/services/computer-store.js'
import { useCredentialStore } from '@/services/credential-store.js'
import { useModelPerformanceStore } from '@/services/model-performance-store.js'
import { useProviderStore } from '@/services/provider-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'
import { useUsageStore } from '@/services/usage-store.js'
import { useUserStore } from '@/services/user-store.js'

let refreshOperation: { generation: number; promise: Promise<void> } | null = null
let dataGeneration = 0

function resetStores(): void {
  // reset() 会 bump generation 并清 in-flight；setState(getInitialState()) 不会
  useComputerStore.getState().reset()
  useAgentStore.setState(useAgentStore.getInitialState(), true)
  useRepoStore.setState(useRepoStore.getInitialState(), true)
  useCollectionStore.setState(useCollectionStore.getInitialState(), true)
  useCredentialStore.getState().reset()
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useTaskStore.setState(useTaskStore.getInitialState(), true)
  useSessionStore.setState(useSessionStore.getInitialState(), true)
  useUserStore.setState(useUserStore.getInitialState(), true)
  // 用量/模型性能的选择、报告都属于账号级状态；换账号或会话失效必须清掉，避免残留 computerId 查询别人的电脑
  useUsageStore.setState(useUsageStore.getInitialState(), true)
  useModelPerformanceStore.setState(useModelPerformanceStore.getInitialState(), true)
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
    // 凭证投影需要绕过 cache hit：启动/重连是外部变更的唯一入口；其它 store 忽略 force。
    force: true,
  }
  // 凭证是次要信息：与其它集合并行加载，但失败不阻塞 App 启动，只记录 error（数量暂不显示）。
  void useCredentialStore
    .getState()
    .fetchCredentials(options)
    .catch(() => undefined)
  await settleAll([
    useComputerStore.getState().fetchComputers(options),
    useAgentStore.getState().fetchAgents(options),
    useRepoStore.getState().fetchRepos(options),
    useCollectionStore.getState().fetchCollections(options),
    useProviderStore.getState().fetchProviders(options),
    useUserStore.getState().fetchUsers(options),
  ])
  if (!options.shouldCommit()) return
  // 首屏/重连只拉「全部可见 open」；closed 展开时按需拉。
  await useTaskStore.getState().refreshTaskLists(options)
  if (!options.shouldCommit()) return
  await useSessionStore
    .getState()
    .fetchLatestSessionSummaries(useTaskStore.getState().openTaskIds, options)
  if (!options.shouldCommit()) return
  // 重连时只对「当前打开的任务详情」补拉一次 Task Event（该任务在断网期间可能产生新评论），
  // 不恢复对全部已打开任务的逐条重拉。
  const openDetailTaskId = useTaskStore.getState().openDetailTaskId
  if (openDetailTaskId !== null) await useTaskStore.getState().loadTask(openDetailTaskId, options)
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
  // 清单选择是账号级状态：除重置 store 外，还要清掉 localStorage 里的 activeCollectionId。
  useCollectionStore.getState().resetSelection()
}
