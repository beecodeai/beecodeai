/**
 * Task 模块 — Task 资源 CRUD + 状态/标签/分配操作
 *
 * POST /api/task/{action}
 */

import type { CreateTaskParams, TaskResponse, UpdateTaskParams } from '../../schemas/index.js'
import type { TaskEvent } from '../../schemas/task-events.js'
import type { HttpClient } from '../http-transport.js'

export type TaskAgentChange =
  | { action: 'assign_agent'; agentId: string }
  | { action: 'pause_agent'; agentId: string }
  | { action: 'resume_agent'; agentId: string }
  | { action: 'remove_agent'; agentId: string }
  | { action: 'assign_role'; role: 'executor' | 'reviewer'; toAgentId: string }

type TaskUpdateAgentsAuthor = {
  id: string
  authorId: string
  authorType: 'human' | 'agent'
  authorTaskId?: string
}

export type TaskUpdateAgentsParams = TaskUpdateAgentsAuthor &
  (
    | {
        changes: TaskAgentChange[]
        add?: never
        pause?: never
        remove?: never
      }
    | {
        changes?: never
        add?: string[]
        pause?: string[]
        remove?: string[]
      }
  )

export class TaskModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(params?: {
    repoId?: string
    status?: 'open' | 'closed'
    isRecurring?: boolean
  }): Promise<TaskResponse[]> {
    return this.#http
      .post('task/list', { ...params })
      .then((response) => (response as { items: TaskResponse[] }).items)
  }

  get(params: { id: string }): Promise<TaskResponse> {
    return this.#http.post('task/get', { ...params })
  }

  create(params: CreateTaskParams): Promise<TaskResponse> {
    return this.#http.post('task/create', { ...params })
  }

  update(params: UpdateTaskParams): Promise<TaskResponse> {
    return this.#http.post('task/update', { ...params })
  }

  updateAutoFollowUp(params: {
    id: string
    enabled: boolean
    authorId: string
    authorType: 'human' | 'agent'
  }): Promise<TaskResponse> {
    return this.#http.post('task/updateAutoFollowUp', { ...params })
  }

  close(params: {
    id: string
    authorId: string
    authorType: 'human' | 'agent'
    permanent?: boolean
  }): Promise<TaskResponse> {
    return this.#http.post('task/close', { ...params })
  }

  reopen(params: {
    id: string
    authorId: string
    authorType: 'human' | 'agent'
  }): Promise<TaskResponse> {
    return this.#http.post('task/reopen', { ...params })
  }

  updateAgents(params: TaskUpdateAgentsParams): Promise<TaskResponse> {
    return this.#http.post('task/updateAgents', { ...params })
  }

  getEvents(params: {
    taskId: string
    afterEventId?: number
    limit?: number
  }): Promise<TaskEvent[]> {
    return this.#http
      .post('task/getEvents', { ...params })
      .then((response) => (response as { items: TaskEvent[] }).items)
  }

  trigger(params: {
    id: string
    authorId: string
    authorType: 'human' | 'agent'
  }): Promise<TaskResponse> {
    return this.#http.post('task/trigger', { ...params })
  }

  copy(params: {
    id: string
    targetRepoId: string
    authorId: string
    authorType: 'human' | 'agent'
  }): Promise<TaskResponse> {
    return this.#http.post('task/copy', { ...params })
  }
}
