/**
 * Session status 派生逻辑
 *
 * 从 registry（内存状态）+ DB session 记录计算统一的派生 status。
 * 所有返回 session 信息的 API 和 WS 推送都使用此函数。
 */
import { join } from 'node:path'
import type { SessionRow } from '../db/sessions'
import type { DerivedStatus } from '../schemas/wire-outbound/sessions'
import { type SessionRowOut, SessionRowSchema } from '../schemas/wire-outbound/sessions'
import type { SessionRegistry } from '../session/registry'
import { taskSessionsDir } from './task-paths'

/**
 * 从 registry + DB 派生统一的 session status。
 *
 * 优先级：registry entry > ended_at > 默认 failed
 * - registry 有 entry → 用 registry status（preparing/idle/turn-running/closing）
 * - ended_at !== null → 'ended'（正常结束）
 * - 其他 → 'failed'（启动失败或 daemon 重启未恢复）
 */
export function deriveSessionStatus(
  registry: SessionRegistry,
  dbSession: SessionRow,
): DerivedStatus {
  const entry = registry.get(dbSession.id)
  if (entry) {
    // 防御层：entry 是残留的僵尸状态（preparing/opening 未正常过渡到 idle）
    // 且 DB 已标记 ended_at → DB 更权威，返回 ended
    if (
      dbSession.ended_at !== null &&
      (entry.status === 'preparing' || entry.status === 'opening')
    ) {
      return 'ended'
    }
    return entry.status
  }
  if (dbSession.ended_at !== null) {
    return dbSession.ended_reason === 'failed' ? 'failed' : 'ended'
  }
  return 'failed'
}

/**
 * 从 DB session 构建带派生 status 的 SessionRowOut（用于 API 返回和 WS 推送）。
 */
export function toSessionRowOut(registry: SessionRegistry, dbSession: SessionRow): SessionRowOut {
  return SessionRowSchema.parse({
    id: dbSession.id,
    task_id: dbSession.task_id,
    agent_id: dbSession.agent_id,
    workdir: dbSession.workdir,
    store_path: join(taskSessionsDir(dbSession.task_id), `${dbSession.id}.sqlite`),
    status: deriveSessionStatus(registry, dbSession),
    created_at: dbSession.created_at,
    ended_at: dbSession.ended_at,
    ended_reason: dbSession.ended_reason,
  })
}
