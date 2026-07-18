/**
 * Daemon 管理 handler
 *
 * POST /api/daemon/info — 查询 daemon 内部状态
 */

import { createRequire } from 'node:module'
import { listAgents } from '../db/agents'
import { getDatabase } from '../db/database'
import { listModelProviders } from '../db/model-providers'
import { getDiskCapacityService } from '../resources/disk-capacity'
import { getSystemInfo } from '../resources/system-info'
import type { RpcHandler } from '../rpc'
import { getRuntimeManager } from '../runtime/manager'
import { type DaemonInfoOut, DaemonInfoSchema } from '../schemas/wire-outbound/daemon'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json') as { version: string }

export const handleDaemonInfo: RpcHandler<Record<string, unknown>, DaemonInfoOut> = async () => {
  const db = getDatabase()
  const agents = listAgents(db)
  const providers = listModelProviders(db)
  const systemInfo = await getSystemInfo()
  let diskTotalBytes: number | null = null
  try {
    diskTotalBytes = (await getDiskCapacityService().read()).total_bytes
  } catch {
    // Daemon Info remains available even if the disk snapshot is unavailable.
  }

  return DaemonInfoSchema.parse({
    version: pkg.version,
    uptime: Math.floor(process.uptime()),
    pid: process.pid,
    nodeVersion: process.version,
    system: {
      cpu_cores: systemInfo.cpuCores,
      memory_total_bytes: systemInfo.memTotalBytes,
      disk_total_bytes: diskTotalBytes,
    },
    runtimeInfos: await getRuntimeManager().listRuntimeInfos(),
    totalAgents: agents.length,
    totalProviders: providers.length,
  })
}
