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
import { getRuntimeManager, runtimeToServeCommand } from '../runtime/manager'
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
  const mimoAgentCount = agents.filter((a) => a.runtime_type === 'mimocode').length

  // opencode 协议族 server 状态（只读，不触发 lazy start）
  const oscStatus = getOpencodeServerStatus()

  // 向后兼容：聚合所有 server 的概览状态
  const entries = Object.values(oscStatus)
  const aggregateOpenCodeServer = {
    initialized: entries.length > 0,
    running: entries.some((s) => s.running),
    providerCount: entries.reduce((sum, s) => sum + s.providerCount, 0),
  }

  return DaemonInfoSchema.parse({
    version: pkg.version,
    uptime: Math.floor(process.uptime()),
    pid: process.pid,
    nodeVersion: process.version,
    registeredRuntimes: getRuntimeManager().listRegistered(),
    supportedRuntimes: [...getRuntimeManager().listSupported()],
    openCodeServer: aggregateOpenCodeServer,
    openCodeServers: oscStatus,
    opencodeAgentCount,
    mimoAgentCount,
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

  // 收集所有 opencode 协议族 agent 对应的 provider_id，按 serveCommand 分组
  const providerMap = new Map<string, Set<string>>()
  const opencodeFamilyTypes = ['opencode', 'mimocode'] as const
  for (const rt of opencodeFamilyTypes) {
    const serveCommand = runtimeToServeCommand(rt)
    const ids = new Set<string>()
    for (const a of agents) {
      if (a.runtime_type === rt && a.provider_id) {
        ids.add(a.provider_id)
      }
    }
    if (ids.size > 0) providerMap.set(serveCommand, ids)
  }

  const providersMap = new Map(
    [...providerMap.entries()].map(([cmd, ids]) => [cmd, buildOpencodeProviders(providers, ids)]),
  )

  await restartOpencodeServer(providersMap)

  const totalProviders = [...providersMap.values()].reduce((sum, cfgs) => sum + cfgs.length, 0)
  const allProviderIds = [...providersMap.values()].flatMap((cfgs) => cfgs.map((p) => p.providerId))

  return RestartResultSchema.parse({
    ok: true as const,
    providerCount: totalProviders,
    providerIds: allProviderIds,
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
