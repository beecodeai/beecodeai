/**
 * Session 模块 — 统一 Session API（wire protocol v4.2）
 *
 * POST /api/session/{action}
 */

import type { GitStatusResult } from '../../schemas/agents-rest.js'
import type { SessionRow } from '../../schemas/sessions.js'
import type { HttpClient } from '../http-transport.js'

// ─── Session store 业务模型（对齐 daemon 新协议）─────────────────────────
//
// 注意：与 webapp 既有的 `SessionMessage`（SDKMessage 形态）不同，这里的是
// daemon per-session store 的「业务模型」行——`content` 才是真正的 SDKMessage。
// 一份 store 行自包含，便于在不依赖 uuid 的情况下按 `seq` 唯一定位增量。

/** daemon session store 的 normalized/raw 行业务模型。 */
export interface StoredSessionMessage {
  sessionId: string
  runtimeType: string
  seq: number
  kind: 'raw' | 'normalized'
  contentType: string
  refSeq: number | null
  /** contentType==='sdk_message' 时为 SDKMessage；其他 content_type 为对应结构。 */
  content: unknown
  createdAt: number
}

/** session/getMessages 返回值信封（新协议）。 */
export interface SessionMessagesEnvelope {
  messages: StoredSessionMessage[]
  /** 同快照 MAX(seq)（含 raw 行），供 WS 订阅衔接。 */
  snapshotSeq: number
  hasMore?: boolean
}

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
    return this.#http.post('session/list', params ?? {})
  }

  get(params: { session_id: string }): Promise<SessionRow> {
    return this.#http.post('session/get', { ...params })
  }

  // ─── Session 生命周期 ──────────────────────────────────────────────

  close(params: { session_id: string }): Promise<unknown> {
    return this.#http.post('session/close', { ...params })
  }

  abandon(params: { session_id: string }): Promise<unknown> {
    return this.#http.post('session/abandon', { ...params })
  }

  getMessages(params: {
    sessionId: string
    beforeSeq?: number
    limit?: number
  }): Promise<SessionMessagesEnvelope> {
    return this.#http.post('session/getMessages', {
      session_id: params.sessionId,
      beforeSeq: params.beforeSeq,
      limit: params.limit,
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
