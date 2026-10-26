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
  TaskUserPreferenceResponse,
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

export type TaskCredentialSource = 'auto' | 'team' | 'personal' | 'task'

/** task/getCredentials 的不可用原因；null 表示可用。 */
export type TaskCredentialUnavailableReason =
  | 'not_authorized'
  | 'task_closed'
  | 'team_deleted'
  | 'owner_disabled'
  | 'task_mismatch'
  | 'credential_deleted'

/** 任务详情「任务凭证」的展示项（task/getCredentials）。 */
export interface TaskCredentialSummary {
  id: number
  name: string
  source: TaskCredentialSource
  teamName: string | null
  available: boolean
  availableReason: TaskCredentialUnavailableReason | null
}

export class TaskModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(params?: {
    repoId?: number
    status?: 'open' | 'closed'
    isRecurring?: boolean
    filter?: 'mine'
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
    filter?: 'mine'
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

  getCredentials(params: { id: number }): Promise<{ items: TaskCredentialSummary[] }> {
    return this.#http.post('task/getCredentials', { ...params })
  }

  /** 人类显式授权（任务必须 open）；失败不落库、不乐观插入。 */
  authorizeCredential(params: {
    taskId: number
    credentialId: number
  }): Promise<{ taskId: number; credentialId: number; authorized: true }> {
    return this.#http.post('task/authorizeCredential', { ...params })
  }

  /** 人类撤回；任务临时凭证不走这里（用 credential/delete）。 */
  revokeCredential(params: {
    taskId: number
    credentialId: number
  }): Promise<{ taskId: number; credentialId: number; revoked: true }> {
    return this.#http.post('task/revokeCredential', { ...params })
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

  setPinned(params: { id: number; pinned: boolean }): Promise<TaskUserPreferenceResponse> {
    return this.#http.post('task/setPinned', { ...params })
  }

  setWatching(params: { id: number; watching: boolean }): Promise<TaskUserPreferenceResponse> {
    return this.#http.post('task/setWatching', { ...params })
  }

  setOwner(params: { id: number; userId: number | null }): Promise<TaskResponse> {
    return this.#http.post('task/setOwner', { ...params })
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

  private resolveTask(task: TaskResponse): TaskResponse {
    return { ...task, fileAccessPaths: this.#http.resolveFileAccessPaths(task.fileAccessPaths) }
  }

  private resolveEvent(event: TaskEvent): TaskEvent {
    return { ...event, fileAccessPaths: this.#http.resolveFileAccessPaths(event.fileAccessPaths) }
  }
}
