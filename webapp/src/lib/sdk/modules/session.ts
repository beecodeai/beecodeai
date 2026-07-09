/**
 * Session 模块 — 统一 Session API（wire protocol v4.2）
 *
 * POST /api/session/{action}
 */

import type { AgentState } from '@/utils/agent-state'
import type { GitStatusResult } from '../../schemas/agents-rest.js'
import type { SessionMessage } from '../../schemas/index.js'
import type { SessionRow } from '../../schemas/sessions.js'
import type { HttpClient } from '../http-transport.js'

// ─── Context Usage ────────────────────────────────────────────────

export interface ContextUsagePayload {
  totalTokens: number
  maxTokens: number
  percentage: number
  rawMaxTokens?: number
  categories?: Array<{ name: string; tokens: number; color: string; isDeferred?: boolean }>
  gridRows?: unknown
  model?: string
  source?: string
}

export interface ContextUsageResponse {
  status: 'available' | 'unavailable'
  runtime: string
  level?: 'full' | 'basic'
  usage?: ContextUsagePayload
  reason?: string
  message?: string
}

// ─── Session Module ────────────────────────────────────────────────

export class SessionModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  // ─── Session CRUD ──────────────────────────────────────────────────

  list(params?: {
    task_id?: string
    agent_id?: string
    status?: AgentState
  }): Promise<SessionRow[]> {
    return this.#http.post('session/list', params ?? {})
  }

  // ─── Session 生命周期 ──────────────────────────────────────────────

  close(params: { id: string }): Promise<SessionRow> {
    return this.#http.post('session/close', { ...params })
  }

  abandon(params: { id: string }): Promise<SessionRow> {
    return this.#http.post('session/abandon', { ...params })
  }

  getMessages(params: {
    sessionId: string
    limit?: number
    offset?: number
    includeSystemMessages?: boolean
  }): Promise<{ messages: SessionMessage[] }> {
    return this.#http.post('session/getMessages', {
      session_id: params.sessionId,
      limit: params.limit,
      offset: params.offset,
      includeSystemMessages: params.includeSystemMessages,
    })
  }

  interrupt(params: { session_id: string }): Promise<{ interrupted: true }> {
    return this.#http.post('session/interrupt', { ...params })
  }

  // ─── Session Info ─────────────────────────────────────────────────

  gitStatus(params: { session_id: string }): Promise<GitStatusResult> {
    return this.#http.post('session/gitStatus', { ...params })
  }

  getContextUsage(params: { session_id: string }): Promise<ContextUsageResponse> {
    return this.#http.post('session/getContextUsage', { ...params })
  }
}
