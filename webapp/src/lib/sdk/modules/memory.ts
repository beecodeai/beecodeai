import type { AgentMemoryMutationState, AgentMemoryState } from '../../schemas/memories-api.js'
import type { HttpClient } from '../http-transport.js'

export type AgentMemoryTarget = { scope: 'agent'; memoryPoolId: number }
export type RepoMemoryTarget = { scope: 'repo'; repoId: number }
export type MemoryTarget = AgentMemoryTarget | RepoMemoryTarget
const humanActor = { authorType: 'human' as const }

export class MemoryModule {
  readonly #http: HttpClient
  constructor(http: HttpClient) {
    this.#http = http
  }

  list(params: MemoryTarget): Promise<AgentMemoryState> {
    const { scope, ...owner } = params
    return this.#http.post('memory/list', {
      ...owner,
      ...humanActor,
      scopes: [scope],
      includeForgotten: true,
    })
  }
  add(
    params: MemoryTarget & { name: string; contents: string[] },
  ): Promise<AgentMemoryMutationState> {
    return this.#http.post('memory/add', { ...params, ...humanActor })
  }
  edit(params: {
    id: number
    ifVersion: number
    name?: string
    content?: string
  }): Promise<AgentMemoryMutationState> {
    return this.#http.post('memory/edit', { ...params, ...humanActor })
  }
  forget(params: { ids: number[] }): Promise<AgentMemoryMutationState> {
    return this.#http.post('memory/forget', { ...params, ...humanActor })
  }
  restore(params: { ids: number[] }): Promise<AgentMemoryMutationState> {
    return this.#http.post('memory/restore', { ...params, ...humanActor })
  }
  purge(params: { ids: number[] }): Promise<AgentMemoryMutationState> {
    return this.#http.post('memory/purge', { ...params, ...humanActor })
  }
}
