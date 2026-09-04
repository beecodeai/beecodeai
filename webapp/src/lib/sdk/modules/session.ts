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
  contextWindow: number
  tokensUsed: number
  tokensLeft: number
  usagePercent: number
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

export type RuntimeFact<T> =
  | { status: 'available'; value: T; source: string; observedAt: number }
  | {
      status: 'unavailable'
      reason: 'sdk_not_supported' | 'no_data'
      message: string
    }

export interface RuntimeContextInfo {
  contextWindow: number
  tokensUsed: number
  tokensLeft: number
  usagePercent: number
}

export interface SessionRuntimeInfoResponse {
  runtime: string
  context: RuntimeFact<RuntimeContextInfo>
  model: RuntimeFact<string>
  reasoningEffort: RuntimeFact<string>
}

const RuntimeFactSchema = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion('status', [
    z.object({
      status: z.literal('available'),
      value,
      source: z.string(),
      observedAt: z.number(),
    }),
    z.object({
      status: z.literal('unavailable'),
      reason: z.enum(['sdk_not_supported', 'no_data']),
      message: z.string(),
    }),
  ])

const SessionRuntimeInfoResponseSchema = z.object({
  runtime: z.string(),
  context: RuntimeFactSchema(
    z.object({
      contextWindow: z.number().nonnegative(),
      tokensUsed: z.number().nonnegative(),
      tokensLeft: z.number().nonnegative(),
      usagePercent: z.number().min(0).max(100),
    }),
  ),
  model: RuntimeFactSchema(z.string()),
  reasoningEffort: RuntimeFactSchema(z.string()),
})

export interface SessionListPage {
  items: SessionRow[]
  nextCursor: string | null
  hasMore: boolean
  total: number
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

  listPage(params?: {
    taskId?: number
    agentId?: number
    computerId?: number
    desiredState?: 'active' | 'ended'
    lastStatus?: NonNullable<SessionRow['lastStatus']>
    taskIds?: number[]
    latestPerTaskAgent?: true
    limit?: number
    cursor?: string
  }): Promise<SessionListPage> {
    return this.#http
      .post('session/list', { ...params, limit: params?.limit ?? 50 })
      .then((response) =>
        z
          .object({
            items: SessionRowSchema.array(),
            nextCursor: z.string().nullable(),
            hasMore: z.boolean(),
            total: z.number().int().nonnegative(),
          })
          .parse(response),
      )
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

  /** @deprecated Compatibility for older callers; new UI reads runtimeInfo().context. */
  getContextUsage(params: { sessionId: number }): Promise<ContextUsageResponse> {
    return this.#http.post('session/contextUsage', { ...params })
  }

  runtimeInfo(params: { sessionId: number }): Promise<SessionRuntimeInfoResponse> {
    return this.#http
      .post('session/runtimeInfo', { ...params })
      .then((response) => SessionRuntimeInfoResponseSchema.parse(response))
  }
}
