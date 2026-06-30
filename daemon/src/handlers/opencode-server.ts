/**
 * Daemon 管理 handler
 *
 * POST /api/daemon/info                    — 查询 daemon 内部状态
 * POST /api/daemon/restartOpencodeServer   — 重启 opencode server
 */

import { createRequire } from 'node:module'
import { listAgents } from '../db/agents'
import { getDatabase } from '../db/database'
import { listModelProviders } from '../db/model-providers'
import type { RpcHandler } from '../rpc'
import { getRuntimeManager } from '../runtime/manager'
import {
  buildOpencodeProviders,
  getOpencodeServerStatus,
  restartOpencodeServer,
} from '../services/opencode-server'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json') as { version: string }

export const handleDaemonInfo: RpcHandler = async () => {
  const db = getDatabase()
  const agents = listAgents(db)
  const providers = listModelProviders(db)

  // opencode agent 数量
  const opencodeAgentCount = agents.filter((a) => a.runtime_type === 'opencode').length

  // opencode server 状态
  const oscStatus = getOpencodeServerStatus()

  // 获取 server URL（如果已启动）
  let opencodeServerUrl: string | null = null
  if (oscStatus.running) {
    try {
      const { getOpencodeServerUrl } = await import('../services/opencode-server')
      opencodeServerUrl = await Promise.resolve(getOpencodeServerUrl()).catch(() => null)
    } catch {
      // 未初始化
    }
  }

  return {
    version: pkg.version,
    uptime: Math.floor(process.uptime()),
    pid: process.pid,
    nodeVersion: process.version,
    registeredRuntimes: getRuntimeManager().listRegistered(),
    supportedRuntimes: getRuntimeManager().listSupported(),
    openCodeServer: {
      initialized: oscStatus.initialized,
      running: oscStatus.running,
      url: opencodeServerUrl,
      providerCount: oscStatus.providerCount,
    },
    opencodeAgentCount,
    totalAgents: agents.length,
    totalProviders: providers.length,
  }
}

export const handleOpencodeServerRestart: RpcHandler = async () => {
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

  return {
    ok: true,
    providerCount: opencodeProviders.length,
    providerIds: opencodeProviders.map((p) => p.providerId),
  }
}
