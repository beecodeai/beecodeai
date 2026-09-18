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
    return this.#http
      .post<TaskResponse>('task/get', { ...params })
      .then((task) => this.resolveTask(task))
  }

  search(params: TaskSearchRequest): Promise<TaskSearchResponse> {
    return this.#http.post('task/search', { ...params })
  }

  create(params: CreateTaskParams): Promise<TaskResponse> {
    return this.#http
      .post<TaskResponse>('task/create', { ...params })
      .then((task) => this.resolveTask(task))
  }

  update(params: UpdateTaskParams): Promise<TaskResponse> {
    return this.#http
      .post<TaskResponse>('task/update', { ...params })
      .then((task) => this.resolveTask(task))
  }

  updateAutoFollowUp(params: { id: number; enabled: boolean }): Promise<TaskResponse> {
    return this.#http.post('task/setAutoFollowUp', { ...params })
  }

  setPinned(params: { id: number; pinned: boolean }): Promise<TaskResponse> {
    return this.#http.post('task/setPinned', { ...params })
  }

  setParent(params: {
    id: number
    parentTaskId: number | null
  }): Promise<{ id: number; parentTaskId: number | null }> {
    return this.#http.post('task/setParent', { ...params })
  }

  markReadThrough(params: {
    taskId: number
    eventId: number
  }): Promise<{ taskId: number; lastReadEventId: number }> {
    return this.#http.post('task/markReadThrough', params)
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
      .then((response) =>
        (response as { items: TaskEvent[] }).items.map((event) => this.resolveEvent(event)),
      )
  }

  getEventsPage(params: {
    taskId: number
    afterEventId?: number
    throughEventId: number
    limit?: number
  }): Promise<TaskEventPage> {
    return this.#http
      .post<TaskEventPage>('task/getEvents', { ...params, limit: params.limit ?? 50 })
      .then((page) => ({ ...page, items: page.items.map((event) => this.resolveEvent(event)) }))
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

  private resolveTask(task: TaskResponse): TaskResponse {
    return { ...task, fileAccessPaths: this.#http.resolveFileAccessPaths(task.fileAccessPaths) }
  }

  private resolveEvent(event: TaskEvent): TaskEvent {
    return { ...event, fileAccessPaths: this.#http.resolveFileAccessPaths(event.fileAccessPaths) }
  }
}
