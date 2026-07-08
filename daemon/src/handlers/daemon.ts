/**
 * Daemon 管理 handler
 *
 * POST /api/daemon/info    — 查询 daemon 内部状态
 * POST /api/daemon/memory  — 查询 daemon 内存使用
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
} from '../schemas/wire-outbound/daemon'
import { buildSessionInfoList, getMemoryReport } from '../services/memory-service'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json') as { version: string }

export const handleDaemonInfo: RpcHandler<Record<string, unknown>, DaemonInfoOut> = async () => {
  const db = getDatabase()
  const agents = listAgents(db)
  const providers = listModelProviders(db)

  const opencodeAgentCount = agents.filter((a) => a.runtime_type === 'opencode').length
  const mimoAgentCount = agents.filter((a) => a.runtime_type === 'mimocode').length

  return DaemonInfoSchema.parse({
    version: pkg.version,
    uptime: Math.floor(process.uptime()),
    pid: process.pid,
    nodeVersion: process.version,
    registeredRuntimes: getRuntimeManager().listRegistered(),
    supportedRuntimes: [...getRuntimeManager().listSupported()],
    opencodeAgentCount,
    mimoAgentCount,
    totalAgents: agents.length,
    totalProviders: providers.length,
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

  for (const entry of report.sessions) {
    const task = getTask(db, entry.task_id)
    if (task) entry.task_title = task.title
    const agent = getAgent(db, entry.agent_id)
    if (agent) entry.agent_display_name = agent.display_name
  }

  return DaemonMemorySchema.parse(report)
}
