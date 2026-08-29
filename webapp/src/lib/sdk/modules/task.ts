/**
 * Task 模块 — Task 资源 CRUD + 状态/标签/分配操作
 *
 * POST /api/task/{action}
 */

import type {
  CreateTaskParams,
  TaskResponse,
  TaskSearchRequest,
  TaskSearchResponse,
  UpdateTaskParams,
} from '../../schemas/index.js'
import type { TaskEvent } from '../../schemas/task-events.js'
import type { HttpClient } from '../http-transport.js'

export type TaskAgentChange =
  | { action: 'assign_agent'; agentId: number }
  | { action: 'pause_agent'; agentId: number }
  | { action: 'resume_agent'; agentId: number }
  | { action: 'remove_agent'; agentId: number }
  | { action: 'assign_role'; role: 'executor' | 'reviewer'; toAgentId: number }

type TaskUpdateAgentsAuthor = { id: number }

export interface TaskListPage {
  items: TaskResponse[]
  nextCursor: string | null
  hasMore: boolean
  total: number
}

export interface TaskEventPage {
  items: TaskEvent[]
  nextAfterEventId: number
  hasMore: boolean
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
        add?: number[]
        pause?: number[]
        remove?: number[]
      }
  )

export class TaskModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(params?: {
    repoId?: number
    status?: 'open' | 'closed'
    isRecurring?: boolean
  }): Promise<TaskResponse[]> {
    return this.#http
      .post('task/list', { ...params })
      .then((response) => (response as { items: TaskResponse[] }).items)
  }

  listPage(params?: {
    repoId?: number
    repoIds?: number[]
    status?: 'open' | 'closed'
    isRecurring?: boolean
    limit?: number
    cursor?: string
  }): Promise<TaskListPage> {
    return this.#http.post('task/list', { ...params, limit: params?.limit ?? 50 })
  }

  get(params: { id: number }): Promise<TaskResponse> {
    return this.#http.post('task/get', { ...params })
  }

  search(params: TaskSearchRequest): Promise<TaskSearchResponse> {
    return this.#http.post('task/search', { ...params })
  }

  create(params: CreateTaskParams): Promise<TaskResponse> {
    return this.#http.post('task/create', { ...params })
  }

  update(params: UpdateTaskParams): Promise<TaskResponse> {
    return this.#http.post('task/update', { ...params })
  }

  updateAutoFollowUp(params: { id: number; enabled: boolean }): Promise<TaskResponse> {
    return this.#http.post('task/setAutoFollowUp', { ...params })
  }

  setPinned(params: { id: number; pinned: boolean }): Promise<TaskResponse> {
    return this.#http.post('task/setPinned', { ...params })
  }

  close(params: { id: number; permanent?: boolean }): Promise<TaskResponse> {
    return this.#http.post('task/close', { ...params })
  }

  reopen(params: { id: number }): Promise<TaskResponse> {
    return this.#http.post('task/reopen', { ...params })
  }

  updateAgents(params: TaskUpdateAgentsParams): Promise<TaskResponse> {
    return this.#http.post('task/updateAgents', { ...params })
  }

  getEvents(params: {
    taskId: number
    afterEventId?: number
    limit?: number
  }): Promise<TaskEvent[]> {
    return this.#http
      .post('task/getEvents', { ...params })
      .then((response) => (response as { items: TaskEvent[] }).items)
  }

  getEventsPage(params: {
    taskId: number
    afterEventId?: number
    throughEventId: number
    limit?: number
  }): Promise<TaskEventPage> {
    return this.#http.post('task/getEvents', { ...params, limit: params.limit ?? 50 })
  }

  trigger(params: { id: number }): Promise<TaskResponse> {
    return this.#http.post('task/trigger', { ...params })
  }

  changeRepo(params: {
    id: number
    repoId: number
    confirmReset?: boolean
  }): Promise<{ task: TaskResponse; resetRequired: boolean }> {
    return this.#http.post('task/changeRepo', { ...params })
  }
}
