import { getClient } from '@/services/agent-client'
import { controlPlane } from '@/services/control-plane'
import { tauriInvoke } from '@/services/tauri-invoke'
import { isTauri } from '@/utils/platform'

interface LocalServerStatus {
  running?: boolean
  publicUrl?: string | null
}

const CACHE_PREFIX = 'beecodeai.localComputerId:'

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function sameLocalServer(serverUrl: string, localUrl: string): boolean {
  try {
    const server = new URL(serverUrl)
    const local = new URL(localUrl)
    if (server.port !== local.port) return false
    if (server.hostname === local.hostname) return true
    return isLoopback(server.hostname) && isLoopback(local.hostname)
  } catch {
    return false
  }
}

async function readLocalServerStatus(): Promise<LocalServerStatus | null> {
  if (!isTauri()) return null
  try {
    return await tauriInvoke<LocalServerStatus>('local_server_status')
  } catch {
    return null
  }
}

/**
 * 本机服务器登录后自动接入本机守护进程。
 *
 * 只在「当前服务器就是本机服务器」时执行；远程服务器不自动建电脑（D2）。
 * 不按名字查找电脑：优先复用本机缓存 / 控制面 computer_id / 唯一一台电脑；
 * 多台且没有缓存时不猜，回退本机页的配置码。
 */
export async function ensureLocalComputerAccess(serverUrl: string): Promise<void> {
  if (!isTauri()) return
  const local = await readLocalServerStatus()
  if (!local?.running || !local.publicUrl || !sameLocalServer(serverUrl, local.publicUrl)) return
  const client = getClient()
  if (!client) return

  const cacheKey = CACHE_PREFIX + new URL(serverUrl).origin
  let computerId = Number(localStorage.getItem(cacheKey)) || null

  if (computerId) {
    try {
      await client.computer.get({ id: computerId })
    } catch {
      computerId = null
      localStorage.removeItem(cacheKey)
    }
  }

  if (!computerId) {
    const status = await controlPlane.status().catch(() => null)
    if (status?.configured && status.server_url && sameLocalServer(status.server_url, serverUrl)) {
      if (status.computer_id) computerId = status.computer_id
    }
  }

  if (!computerId) {
    const computers = await client.computer.list()
    if (computers.length === 1) computerId = computers[0]!.id
    else if (computers.length === 0) {
      const created = await client.computer.create({ name: '本机' })
      computerId = created.computerId
    } else {
      return
    }
  }

  const config = await client.computer.installConfig({ id: computerId })
  await controlPlane.saveConfig(config.daemonInstallConfig)
  const status = await controlPlane.status().catch(() => null)
  let healthy = false
  if (status?.output) {
    try {
      const parsed = JSON.parse(status.output) as { health?: unknown }
      healthy = parsed.health === true
    } catch {
      healthy = false
    }
  }
  if (!healthy) await controlPlane.startDaemon()
  localStorage.setItem(cacheKey, String(computerId))
}
