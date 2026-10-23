/**
 * Memory 模块 — 记忆条目查询与软删除
 *
 * POST /api/memory/{list|get|delete|restore}
 * 写入（record/review）只由 Agent CLI 调用，Webapp 查看 + 删除 + 恢复。
 */

import type {
  MemoryEntryLite,
  MemoryGetResult,
  MemoryListParams,
} from '../../schemas/memories-api.js'
import type { HttpClient } from '../http-transport.js'

export class MemoryModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(params: MemoryListParams): Promise<MemoryEntryLite[]> {
    return this.#http
      .post('memory/list', { ...params })
      .then((response) => (response as { items: MemoryEntryLite[] }).items)
  }

  get(id: number): Promise<MemoryGetResult> {
    return this.#http.post<MemoryGetResult>('memory/get', { id })
  }

  delete(id: number): Promise<Record<string, never>> {
    return this.#http.post<Record<string, never>>('memory/delete', { id })
  }

  restore(id: number): Promise<{ id: number; kind: string; status: string }> {
    return this.#http.post<{ id: number; kind: string; status: string }>('memory/restore', { id })
  }
}
