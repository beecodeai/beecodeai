/**
 * Task 模块 — Task 资源 CRUD + 状态/标签/分配操作
 *
 * POST /api/task/{action}
 */

import type { CreateTaskParams, TaskResponse, UpdateTaskParams } from '../../schemas/index.js'
import type { TaskEvent } from '../../schemas/task-events.js'
import type { HttpClient } from '../http-transport.js'

/** 任务阶段更新参数 */
export interface TaskUpdateStageParams {
  id: string
  stage: string | null
  author_id: string
  author_type: 'human' | 'agent'
}

export type TaskAgentChange =
  | { action: 'assign_agent'; agent_id: string }
  | { action: 'pause_agent'; agent_id: string }
  | { action: 'resume_agent'; agent_id: string }
  | { action: 'remove_agent'; agent_id: string }
  | { action: 'assign_role'; role: 'executor' | 'reviewer'; to_agent_id: string }

type TaskUpdateAgentsAuthor = {
  id: string
  author_id: string
  author_type: 'human' | 'agent'
  author_task_id?: string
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
    repo_id?: string
    status?: 'open' | 'closed'
    is_recurring?: boolean
  }): Promise<TaskResponse[]> {
    return this.#http.post('task/list', { ...params })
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

  updateStage(params: TaskUpdateStageParams): Promise<TaskResponse> {
    return this.#http.post('task/updateStage', { ...params })
  }

  updateAutoFollowUp(params: {
    id: string
    enabled: boolean
    author_id: string
    author_type: 'human' | 'agent'
  }): Promise<TaskResponse> {
    return this.#http.post('task/updateAutoFollowUp', { ...params })
  }

  close(params: {
    id: string
    author_id: string
    author_type: 'human' | 'agent'
    permanent?: boolean
  }): Promise<TaskResponse> {
    return this.#http.post('task/close', { ...params })
  }

  reopen(params: {
    id: string
    author_id: string
    author_type: 'human' | 'agent'
  }): Promise<TaskResponse> {
    return this.#http.post('task/reopen', { ...params })
  }

  updateAgents(params: TaskUpdateAgentsParams): Promise<TaskResponse> {
    return this.#http.post('task/updateAgents', { ...params })
  }

  getEvents(params: { task_id: string; after_id?: number }): Promise<TaskEvent[]> {
    return this.#http.post('task/getEvents', { ...params })
  }

  trigger(params: {
    id: string
    author_id: string
    author_type: 'human' | 'agent'
  }): Promise<TaskResponse> {
    return this.#http.post('task/trigger', { ...params })
  }

  copy(params: {
    id: string
    target_repo_id: string
    author_id: string
    author_type: 'human' | 'agent'
  }): Promise<TaskResponse> {
    return this.#http.post('task/copy', { ...params })
  }
}
