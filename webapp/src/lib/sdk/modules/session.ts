import { z } from 'zod'
/**
 * Session 模块 — 统一 Session API（wire protocol v4.2）
 *
 * POST /api/session/{action}
 */

import type { GitStatusResult } from '../../schemas/agents-api.js'
import {
  type SessionRow,
  SessionRowSchema,
  type SessionStatus,
  SessionStatusSchema,
} from '../../schemas/sessions.js'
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
    taskId?: number
    agentId?: number
    computerId?: string
    desiredState?: 'active' | 'ended'
    lastStatus?: NonNullable<SessionRow['lastStatus']>
  }): Promise<SessionRow[]> {
    return this.#http
      .post('session/list', params ?? {})
      .then((response) => z.object({ items: SessionRowSchema.array() }).parse(response).items)
  }

  get(params: { sessionId: number }): Promise<SessionRow> {
    return this.#http
      .post('session/get', { ...params })
      .then((response) => SessionRowSchema.parse(response))
  }

  // ─── Session 生命周期 ──────────────────────────────────────────────

  close(params: { sessionId: number }): Promise<unknown> {
    return this.#http.post('session/close', { ...params })
  }

  abandon(params: { sessionId: number }): Promise<unknown> {
    return this.#http.post('session/abandon', { ...params })
  }

  interrupt(params: { sessionId: number }): Promise<{ interrupted: true }> {
    return this.#http.post('session/interrupt', { ...params })
  }

  // ─── Session Info ─────────────────────────────────────────────────

  status(params: { sessionId: number }): Promise<SessionStatus> {
    return this.#http
      .post('session/status', { ...params })
      .then((response) => SessionStatusSchema.parse(response))
  }

  gitStatus(params: { sessionId: number; computerId: number }): Promise<GitStatusResult> {
    return this.#http.post('session/gitStatus', { ...params })
  }

  getContextUsage(params: {
    sessionId: number
    computerId: number
  }): Promise<ContextUsageResponse> {
    return this.#http.post('session/contextUsage', { ...params })
  }
}
