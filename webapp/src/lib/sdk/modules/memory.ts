import type { AgentMemoryMutationState, AgentMemoryState } from '../../schemas/memories-rest.js'
import type { HttpClient } from '../http-transport.js'

interface AgentMemoryTarget {
  agent_id: string
}

const humanProjection = { include_forgotten: true, author_type: 'human' as const }

export class MemoryModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(params: AgentMemoryTarget): Promise<AgentMemoryState> {
    return this.#http.post('memory/list', { ...params, include_forgotten: true })
  }

  add(params: AgentMemoryTarget & { contents: string[] }): Promise<AgentMemoryMutationState> {
    return this.#http.post('memory/add', { ...params, ...humanProjection })
  }

  edit(
    params: AgentMemoryTarget & { id: number; content: string },
  ): Promise<AgentMemoryMutationState> {
    return this.#http.post('memory/edit', { ...params, ...humanProjection })
  }

  forget(params: AgentMemoryTarget & { ids: number[] }): Promise<AgentMemoryMutationState> {
    return this.#http.post('memory/forget', { ...params, ...humanProjection })
  }

  restore(params: AgentMemoryTarget & { ids: number[] }): Promise<AgentMemoryMutationState> {
    return this.#http.post('memory/restore', { ...params, ...humanProjection })
  }

  purge(params: AgentMemoryTarget & { ids: number[] }): Promise<AgentMemoryMutationState> {
    return this.#http.post('memory/purge', { ...params, ...humanProjection })
  }
}
