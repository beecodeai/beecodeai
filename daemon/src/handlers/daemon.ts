/**
 * Daemon 管理 handler
 *
 * POST /api/daemon/info                    — 查询 daemon 内部状态
 * POST /api/daemon/restartOpencodeServer   — @deprecated 共享 server 已移除，保留 no-op
 */

import { createRequire } from 'node:module'
import { getAgent, listAgents } from '../db/agents'
import { getDatabase } from '../db/database'
import { listModelProviders } from '../db/model-providers'
import { listUnfinishedSessions } from '../db/sessions'
import { getTask } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { getRuntimeManager } from '../runtime/manager'
import {
  type DaemonInfoOut,
  DaemonInfoSchema,
  type DaemonMemoryOut,
  DaemonMemorySchema,
  type RestartResultOut,
  RestartResultSchema,
} from '../schemas/wire-outbound/daemon'
import { buildSessionInfoList, getMemoryReport } from '../services/memory-service'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json') as { version: string }

export const handleDaemonInfo: RpcHandler<Record<string, unknown>, DaemonInfoOut> = async () => {
  const db = getDatabase()
  const agents = listAgents(db)
  const providers = listModelProviders(db)

  // opencode agent 数量
  const opencodeAgentCount = agents.filter((a) => a.runtime_type === 'opencode').length
  const mimoAgentCount = agents.filter((a) => a.runtime_type === 'mimocode').length

  // 共享 server pool 已移除，始终返回空状态（前端未删字段前保留兼容）
  const aggregateOpenCodeServer = {
    initialized: false,
    running: false,
    providerCount: 0,
  }
  const openCodeServers: Record<string, { providerCount: number; running: boolean }> = {}

  return DaemonInfoSchema.parse({
    version: pkg.version,
    uptime: Math.floor(process.uptime()),
    pid: process.pid,
    nodeVersion: process.version,
    registeredRuntimes: getRuntimeManager().listRegistered(),
    supportedRuntimes: [...getRuntimeManager().listSupported()],
    openCodeServer: aggregateOpenCodeServer,
    openCodeServers,
    opencodeAgentCount,
    mimoAgentCount,
    totalAgents: agents.length,
    totalProviders: providers.length,
  })
}

/**
 * @deprecated 共享 server pool 已移除。
 * per-session server 在 session 创建时自动启动，无需手动重启。
 * 保留此 no-op 供旧前端兼容，待前端 [#beecodeai_3] 清理后删除。
 */
export const handleOpencodeServerRestart: RpcHandler<
  Record<string, unknown>,
  RestartResultOut
> = async () => {
  return RestartResultSchema.parse({
    ok: true as const,
    providerCount: 0,
    providerIds: [],
  })
}

export const handleDaemonMemory: RpcHandler<
  Record<string, unknown>,
  DaemonMemoryOut
> = async () => {
  const db = getDatabase()
  const sessions = listUnfinishedSessions(db)
  const sessionInfos = buildSessionInfoList(sessions)
  const report = getMemoryReport(sessionInfos)

  // 补充 task_title 和 agent_display_name
  for (const entry of report.sessions) {
    const task = getTask(db, entry.task_id)
    if (task) entry.task_title = task.title
    const agent = getAgent(db, entry.agent_id)
    if (agent) entry.agent_display_name = agent.display_name
  }

  return DaemonMemorySchema.parse(report)
}
