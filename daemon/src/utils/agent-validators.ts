/**
 * Agent 校验工具 — 校验 Agent ID 是否存在于数据库
 */
import { listAgentsByIds } from '../db/agents'
import type { getDatabase } from '../db/database'

/**
 * 过滤掉不存在的 Agent ID，记录日志。
 *
 * 评论中通过 mention:// 引用的 agent 可能已被删除，不能分配不存在的 agent。
 * Stage 自动分配的 mentioned_agent_ids 有同样的问题。
 *
 * 使用批量查询避免 N+1 问题。
 */
export function filterExistingAgents(
  db: ReturnType<typeof getDatabase>,
  agentIds: string[],
  logTag: string = 'agent-validators',
): string[] {
  if (agentIds.length === 0) return []
  const existing = new Set(listAgentsByIds(db, agentIds).map((a) => a.id))
  return agentIds.filter((agentId) => {
    const exists = existing.has(agentId)
    if (!exists) {
      console.warn(`[${logTag}] 忽略不存在的 Agent: "${agentId}"`)
    }
    return exists
  })
}
