/**
 * Daemon 管理 handler
 *
 * POST /api/daemon/info — 查询 daemon 内部状态
 */

import { createRequire } from 'node:module'
import { listAgents } from '../db/agents'
import { getDatabase } from '../db/database'
import { listModelProviders } from '../db/model-providers'
import type { RpcHandler } from '../rpc'
import { getRuntimeManager } from '../runtime/manager'
import { type DaemonInfoOut, DaemonInfoSchema } from '../schemas/wire-outbound/daemon'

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
