/**
 * OpenCode Server 管理 handler
 *
 * POST /api/daemon/restartOpencodeServer — 重启 opencode server（重新读取 provider 配置）
 */

import { listAgents } from '../db/agents'
import { getDatabase } from '../db/database'
import { listModelProviders } from '../db/model-providers'
import type { RpcHandler } from '../rpc'
import { buildOpencodeProviders, restartOpencodeServer } from '../services/opencode-server'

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
