/**
 * Session Store 类型定义 + 状态判断工具函数
 */
import type { AgentState } from '@/utils/agent-state.js'

// ---------------------------------------------------------------------------
// SessionConfig
// ---------------------------------------------------------------------------

export interface SessionConfig {
  id: string
  taskId: string
  agentId: string
  workdir: string
  status: AgentState
  createdAt: number
  endedAt: number | null
  endedReason: string | null
}

// ---------------------------------------------------------------------------
// 状态判断辅助函数
// ---------------------------------------------------------------------------

/** 终态：session 已结束或失败 */
const TERMINAL_STATUSES: readonly SessionConfig['status'][] = ['ended', 'failed']

/** 活跃状态：session 正在运行或准备中 */
const ACTIVE_STATUSES: readonly SessionConfig['status'][] = [
  'preparing',
  'opening',
  'idle',
  'turn-running',
  'closing',
]

/** 判断 session 状态是否为终态（ended/failed） */
export function isTerminalSessionStatus(status: SessionConfig['status']): boolean {
  return TERMINAL_STATUSES.includes(status)
}

/** 判断 session 状态是否为活跃状态（preparing/idle/turn-running/closing） */
export function isActiveSessionStatus(status: SessionConfig['status']): boolean {
  return ACTIVE_STATUSES.includes(status)
}

/**
 * 统一派生 (taskId, agentId) 的 Agent 状态。
 *
 * 按 agentId 找最新的 session（不管状态），以最新 session 为准：
 * - 最新 session 的 status 直接返回
 * - 无 session → idle
 */
export function getAgentStateFromSessions(
  sessions: Record<string, SessionConfig[]>,
  taskId: string,
  agentId: string,
): AgentState {
  const sessionList = sessions[taskId] ?? []
  const agentSessions = sessionList.filter((s) => s.agentId === agentId)
  if (agentSessions.length === 0) return 'idle'
  // 按 createdAt 降序，取最新 session（与详情页排序逻辑一致）
  const sorted = agentSessions.toSorted((a, b) => b.createdAt - a.createdAt)
  return sorted[0].status
}

// ---------------------------------------------------------------------------
// API 响应类型 + 字段映射
// ---------------------------------------------------------------------------

export interface SessionRowResponse {
  id: string
  task_id: string
  agent_id: string
  workdir: string
  status: AgentState
  created_at: number
  ended_at: number | null
  ended_reason: string | null
}

export function fromApi(api: SessionRowResponse): SessionConfig {
  return {
    id: api.id,
    taskId: api.task_id,
    agentId: api.agent_id,
    workdir: api.workdir,
    status: api.status,
    createdAt: api.created_at,
    endedAt: api.ended_at,
    endedReason: api.ended_reason,
  }
}
