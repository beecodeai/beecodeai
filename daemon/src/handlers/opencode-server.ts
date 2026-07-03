/**
 * Daemon 管理 handler
 *
 * POST /api/daemon/info                    — 查询 daemon 内部状态
 * POST /api/daemon/restartOpencodeServer   — 重启 opencode server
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
import {
  buildOpencodeProviders,
  getOpencodeServerStatus,
  restartOpencodeServer,
} from '../services/opencode-server'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json') as { version: string }

export const handleDaemonInfo: RpcHandler<Record<string, unknown>, DaemonInfoOut> = async () => {
  const db = getDatabase()
  const agents = listAgents(db)
  const providers = listModelProviders(db)

  // opencode agent 数量
  const opencodeAgentCount = agents.filter((a) => a.runtime_type === 'opencode').length

  // opencode server 状态（只读，不触发 lazy start）
  const oscStatus = getOpencodeServerStatus()

  return DaemonInfoSchema.parse({
    version: pkg.version,
    uptime: Math.floor(process.uptime()),
    pid: process.pid,
    nodeVersion: process.version,
    registeredRuntimes: getRuntimeManager().listRegistered(),
    supportedRuntimes: [...getRuntimeManager().listSupported()],
    openCodeServer: {
      initialized: oscStatus.initialized,
      running: oscStatus.running,
      providerCount: oscStatus.providerCount,
    },
    opencodeAgentCount,
    totalAgents: agents.length,
    totalProviders: providers.length,
  })
}

export const handleOpencodeServerRestart: RpcHandler<
  Record<string, unknown>,
  RestartResultOut
> = async () => {
  const db = getDatabase()
  const agents = listAgents(db)
  const providers = listModelProviders(db)

  // 收集所有 opencode agent 对应的 provider_id
  const agentProviderIds = new Set<string>()
  for (const a of agents) {
    if (a.runtime_type === 'opencode' && a.provider_id) {
      agentProviderIds.add(a.provider_id)
    }
  }

  const opencodeProviders = buildOpencodeProviders(providers, agentProviderIds)

  await restartOpencodeServer(opencodeProviders)

  return RestartResultSchema.parse({
    ok: true as const,
    providerCount: opencodeProviders.length,
    providerIds: opencodeProviders.map((p) => p.providerId),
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
