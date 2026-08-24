import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskSearchResponse } from '@/lib/schemas/search-api'

const searchTasks = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ task: { search: searchTasks } }),
}))

import { useSearchStore } from '@/services/search-store'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function response(taskId: number, nextOffset: number | null = null): TaskSearchResponse {
  return {
    items: [
      {
        task: {
          id: taskId,
          title: `任务 ${taskId}`,
          repoId: 7,
          repoName: 'BeeCodeAI',
          status: 'open',
          updatedAt: taskId,
        },
        match: { parts: [{ text: `命中 ${taskId}`, highlighted: true }] },
      },
    ],
    nextOffset,
  }
}

afterEach(() => {
  searchTasks.mockReset()
  useSearchStore.getState().reset()
})

describe('search store request ordering', () => {
  it('ignores an older query that finishes after a newer query', async () => {
    const oldRequest = deferred<TaskSearchResponse>()
    const currentRequest = deferred<TaskSearchResponse>()
    searchTasks.mockReturnValueOnce(oldRequest.promise).mockReturnValueOnce(currentRequest.promise)
    useSearchStore.getState().initializeScope([7], '当前清单')

    useSearchStore.getState().setDraftQuery('旧查询')
    const oldSearch = useSearchStore.getState().submit()
    useSearchStore.getState().setDraftQuery('新查询')
    const currentSearch = useSearchStore.getState().submit()

    currentRequest.resolve(response(2))
    await currentSearch
    oldRequest.resolve(response(1))
    await oldSearch

    expect(useSearchStore.getState()).toMatchObject({
      submittedQuery: '新查询',
      items: response(2).items,
      loading: false,
      error: null,
    })
  })

  it('restarts a submitted search when its repository scope changes', async () => {
    searchTasks.mockResolvedValueOnce(response(1)).mockResolvedValueOnce(response(2))
    useSearchStore.getState().initializeScope([7], '当前清单')
    useSearchStore.getState().setDraftQuery('中文')
    await useSearchStore.getState().submit()

    await useSearchStore.getState().applyScope([8, 9], '自定义范围 · 2 个代码库')

    expect(searchTasks).toHaveBeenLastCalledWith({ query: '中文', repoIds: [8, 9] })
    expect(useSearchStore.getState()).toMatchObject({
      repoIds: [8, 9],
      scopeLabel: '自定义范围 · 2 个代码库',
      items: response(2).items,
    })
  })
})

describe('search store pagination', () => {
  it('appends the next page and keeps the loaded results when loading more fails', async () => {
    searchTasks.mockResolvedValueOnce(response(1, 10)).mockResolvedValueOnce(response(2, 20))
    useSearchStore.getState().initializeScope([7], '当前清单')
    useSearchStore.getState().setDraftQuery('任务')
    await useSearchStore.getState().submit()
    await useSearchStore.getState().loadMore()

    expect(searchTasks).toHaveBeenLastCalledWith({ query: '任务', repoIds: [7], offset: 10 })
    expect(useSearchStore.getState().items.map((item) => item.task.id)).toEqual([1, 2])

    searchTasks.mockRejectedValueOnce(new Error('网络超时'))
    await useSearchStore.getState().loadMore()

    expect(useSearchStore.getState()).toMatchObject({
      items: [...response(1, 10).items, ...response(2, 20).items],
      nextOffset: 20,
      loadingMore: false,
      loadMoreError: '网络超时',
    })
  })

  it('deduplicates tasks when distinct pages overlap', async () => {
    searchTasks
      .mockResolvedValueOnce(response(1, 10))
      .mockResolvedValueOnce({ items: response(1).items, nextOffset: null })
    useSearchStore.getState().initializeScope([7], '当前清单')
    useSearchStore.getState().setDraftQuery('任务')
    await useSearchStore.getState().submit()
    await useSearchStore.getState().loadMore()

    expect(useSearchStore.getState().items.map((item) => item.task.id)).toEqual([1])
  })
})

describe('search store page preservation', () => {
  it('keeps the first initialized scope and records the list scroll position', () => {
    useSearchStore.getState().initializeScope([7, 8], '当前清单')
    useSearchStore.getState().initializeScope([9], '另一个清单')
    useSearchStore.getState().setScrollTop(432)

    expect(useSearchStore.getState()).toMatchObject({
      initialized: true,
      repoIds: [7, 8],
      scopeLabel: '当前清单',
      scrollTop: 432,
    })
  })
})
