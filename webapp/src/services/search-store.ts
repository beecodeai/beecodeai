import { create } from 'zustand'
import type { TaskSearchItem, TaskSearchRequest } from '@/lib/schemas/search-api'
import { getClient } from '@/services/agent-client'

interface SearchState {
  initialized: boolean
  draftQuery: string
  submittedQuery: string
  repoIds: number[]
  scopeLabel: string
  items: TaskSearchItem[]
  nextOffset: number | null
  loading: boolean
  loadingMore: boolean
  error: string | null
  loadMoreError: string | null
  scrollTop: number
  initializeScope: (repoIds: number[], scopeLabel: string) => void
  setDraftQuery: (query: string) => void
  applyScope: (repoIds: number[], scopeLabel: string) => Promise<void>
  submit: () => Promise<void>
  loadMore: () => Promise<void>
  setScrollTop: (scrollTop: number) => void
  reset: () => void
}

const initialState = {
  initialized: false,
  draftQuery: '',
  submittedQuery: '',
  repoIds: [] as number[],
  scopeLabel: '',
  items: [] as TaskSearchItem[],
  nextOffset: null as number | null,
  loading: false,
  loadingMore: false,
  error: null as string | null,
  loadMoreError: null as string | null,
  scrollTop: 0,
}

function uniqueIds(repoIds: number[]): number[] {
  return [...new Set(repoIds)]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '搜索服务暂时不可用'
}

function appendUnique(current: TaskSearchItem[], incoming: TaskSearchItem[]): TaskSearchItem[] {
  const seen = new Set(current.map((item) => item.task.id))
  return [...current, ...incoming.filter((item) => !seen.has(item.task.id))]
}

export const useSearchStore = create<SearchState>()((set, get) => {
  let latestRequestId = 0

  async function request(params: TaskSearchRequest) {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    return client.task.search(params)
  }

  async function submitQuery(query: string, repoIds: number[]): Promise<void> {
    const normalizedQuery = query.trim()
    if (!normalizedQuery) return
    const requestId = ++latestRequestId
    set({
      submittedQuery: normalizedQuery,
      items: [],
      nextOffset: null,
      loading: true,
      loadingMore: false,
      error: null,
      loadMoreError: null,
      scrollTop: 0,
    })
    try {
      const result = await request({ query: normalizedQuery, repoIds })
      if (requestId !== latestRequestId) return
      set({ items: result.items, nextOffset: result.nextOffset, loading: false })
    } catch (error) {
      if (requestId !== latestRequestId) return
      set({ loading: false, error: errorMessage(error) })
    }
  }

  return {
    ...initialState,
    initializeScope: (repoIds, scopeLabel) => {
      if (get().initialized) return
      set({ initialized: true, repoIds: uniqueIds(repoIds), scopeLabel })
    },
    setDraftQuery: (draftQuery) => set({ draftQuery }),
    applyScope: async (repoIds, scopeLabel) => {
      const normalizedRepoIds = uniqueIds(repoIds)
      set({ repoIds: normalizedRepoIds, scopeLabel })
      const query = get().submittedQuery
      if (query) await submitQuery(query, normalizedRepoIds)
    },
    submit: async () => submitQuery(get().draftQuery, get().repoIds),
    loadMore: async () => {
      const { submittedQuery, repoIds, nextOffset, loadingMore } = get()
      if (!submittedQuery || nextOffset === null || loadingMore) return
      const requestId = ++latestRequestId
      set({ loadingMore: true, loadMoreError: null })
      try {
        const result = await request({ query: submittedQuery, repoIds, offset: nextOffset })
        if (requestId !== latestRequestId) return
        set((state) => ({
          items: appendUnique(state.items, result.items),
          nextOffset: result.nextOffset,
          loadingMore: false,
        }))
      } catch (error) {
        if (requestId !== latestRequestId) return
        set({ loadingMore: false, loadMoreError: errorMessage(error) })
      }
    },
    setScrollTop: (scrollTop) => set({ scrollTop }),
    reset: () => {
      latestRequestId += 1
      set(initialState)
    },
  }
})
