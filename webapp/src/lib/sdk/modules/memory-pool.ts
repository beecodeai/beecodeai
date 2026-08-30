import type { AgentResponse } from '../../schemas/agents-api.js'
import type {
  MemoryPoolListItemResponse,
  MemoryPoolResponse,
} from '../../schemas/memory-pools-api.js'
import type { HttpClient } from '../http-transport.js'

const humanActor = { authorType: 'human' as const }

export class MemoryPoolModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<MemoryPoolListItemResponse[]> {
    return this.#http
      .post('memoryPool/list', humanActor)
      .then((response) => (response as { items: MemoryPoolListItemResponse[] }).items)
  }

  get(id: number): Promise<MemoryPoolResponse> {
    return this.#http.post('memoryPool/get', { ...humanActor, id })
  }

  create(name: string): Promise<MemoryPoolResponse> {
    return this.#http.post('memoryPool/create', { ...humanActor, name })
  }

  rename(id: number, name: string): Promise<MemoryPoolResponse> {
    return this.#http.post('memoryPool/rename', { ...humanActor, id, name })
  }

  bind(agentId: number, memoryPoolId: number): Promise<AgentResponse> {
    return this.#http.post('memoryPool/bind', {
      ...humanActor,
      agentId,
      memoryPoolId,
    })
  }

  delete(id: number): Promise<MemoryPoolResponse> {
    return this.#http.post('memoryPool/delete', { ...humanActor, id })
  }

  merge(
    targetPoolId: number,
    sourcePoolIds: number[],
  ): Promise<{ sources: MemoryPoolResponse[]; target: MemoryPoolResponse }> {
    return this.#http.post('memoryPool/merge', {
      ...humanActor,
      targetPoolId,
      sourcePoolIds,
    })
  }
}
