/**
 * Session 模块 — 统一 Session API（wire protocol v4.2）
 *
 * POST /api/session/{action}
 */

import type { GitStatusResult } from '../../schemas/agents-rest.js'
import { type SessionRow, SessionRowSchema } from '../../schemas/sessions.js'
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
    computer_id?: string
    desired_state?: 'active' | 'ended'
    last_status?: NonNullable<SessionRow['last_status']>
  }): Promise<SessionRow[]> {
    return this.#http
      .post('session/list', params ?? {})
      .then((response) => SessionRowSchema.array().parse(response))
  }

  get(params: { session_id: string }): Promise<SessionRow> {
    return this.#http
      .post('session/get', { ...params })
      .then((response) => SessionRowSchema.parse(response))
  }

  // ─── Session 生命周期 ──────────────────────────────────────────────

  close(params: { session_id: string }): Promise<unknown> {
    return this.#http.post('session/close', { ...params })
  }

  abandon(params: { session_id: string }): Promise<unknown> {
    return this.#http.post('session/abandon', { ...params })
  }

  interrupt(params: { session_id: string }): Promise<{ interrupted: true }> {
    return this.#http.post('session/interrupt', { ...params })
  }

  // ─── Session Info ─────────────────────────────────────────────────

  gitStatus(params: { session_id: string; computer_id: string }): Promise<GitStatusResult> {
    return this.#http.post('session/gitStatus', { ...params })
  }

  getContextUsage(params: {
    session_id: string
    computer_id: string
  }): Promise<ContextUsageResponse> {
    return this.#http.post('session/getContextUsage', { ...params })
  }
}
