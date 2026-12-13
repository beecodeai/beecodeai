import type { Computer } from '@/lib/schemas/computers-api'
import { getClient } from '@/services/agent-client'
import { controlPlane, type LocalServerStatus } from '@/services/control-plane'
import { hasLocalRuntime, localRuntime, resolveLocalServerUrl } from '@/services/local-runtime'
import { isTauri } from '@/utils/platform'

const CACHE_PREFIX = 'beecodeai.localComputerId:'

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/** 两个地址是否指向同一台本机服务端：端口相同，且主机名相同或都是回环。 */
export function sameLocalServer(serverUrl: string, localUrl: string): boolean {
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

/**
 * 业务地址是不是本机服务：和本机服务地址指向同一处，或同端口且存的是回环地址。
 *
 * 和 `connectServer` 共用同一条判据：本机服务公布局域网 IP、用户存 localhost 时，
 * 仍算本机，不能出现「业务面接本机、本机页显示远程」的两幅画面。
 */
export function isLocalBusinessUrl(url: string, publicUrl: string): boolean {
  if (sameLocalServer(url, publicUrl)) return true
  try {
    const a = new URL(url)
    const b = new URL(publicUrl)
    return (
      a.port === b.port &&
      (a.hostname === 'localhost' || a.hostname === '127.0.0.1' || a.hostname === '[::1]')
    )
  } catch {
    return false
  }
}

/**
 * 本机接入器的两端（桌面走 Tauri 命令、手机走 Capacitor 插件）。
 *
 * 只抽出「读现状 + 落配置」这两步：找哪台电脑、装哪份配置的逻辑两边完全一样，
 * 不能在两个平台各写一份，否则多台电脑时的取舍迟早对不上。
 */
interface LocalDaemonTarget {
  /** 控制面里已经配好的电脑编号；没有为 null。 */
  computerId: number | null
  configured: boolean
  configuredServerUrl: string | null
  /** 手机版：接入器是否已经在跑并指向当前这个本机服务器（允许回环/局域网地址不同）。 */
  configuredForThisServer?: boolean
  /** 落配置并让它生效（手机是 connectDaemon：写码 + 立即拉起）。 */
  applyConfig(code: string): Promise<void>
}

async function desktopTarget(serverUrl: string): Promise<LocalDaemonTarget | null> {
  const local: LocalServerStatus | null = await controlPlane.localServerStatus().catch(() => null)
  if (!local?.running || !local.publicUrl || !sameLocalServer(serverUrl, local.publicUrl))
    return null
  const status = await controlPlane.status().catch(() => null)
  return {
    computerId: status?.computer_id ?? null,
    configured: Boolean(status?.configured),
    configuredServerUrl: status?.server_url ?? null,
    async applyConfig(code: string) {
      await controlPlane.saveConfig(code)
      const next = await controlPlane.status().catch(() => null)
      let healthy = false
      if (next?.output) {
        try {
          healthy = (JSON.parse(next.output) as { health?: unknown }).health === true
        } catch {
          healthy = false
        }
      }
      if (!healthy) await controlPlane.startDaemon()
    },
  }
}

async function androidTarget(serverUrl: string): Promise<LocalDaemonTarget | null> {
  const local = await localRuntime.status().catch(() => null)
  if (local?.server.state !== 'running') return null
  // 主机版只连本机：业务地址恒为回环，局域网地址只用于给其他设备展示。
  const loopbackUrl = resolveLocalServerUrl(local.server)
  if (!sameLocalServer(serverUrl, loopbackUrl)) return null
  const configuredServerUrl = local.daemon.serverUrl
  const serverUrls = [loopbackUrl, ...(local.server.addresses ?? []).map((item) => item.url)]
  return {
    computerId: local.daemon.computerId,
    configured: local.daemon.state !== 'unconfigured',
    configuredServerUrl,
    configuredForThisServer:
      (local.daemon.state === 'running' || local.daemon.state === 'starting') &&
      configuredServerUrl != null &&
      serverUrls.some((url) => sameLocalServer(configuredServerUrl, url)),
    async applyConfig(code: string) {
      // 本机服务器给自己的接入器写配置，不是用户主动接入，不能切接入模式。
      await localRuntime.connectDaemon(code, 'server')
    },
  }
}

/**
 * 本机服务器登录后自动接入本机接入器。
 *
 * 只在「当前服务器就是本机服务器」时执行；远程服务器不自动建电脑（D2）。
 * 不按名字查找电脑：优先复用本机缓存 / 控制面 computer_id / 唯一一台电脑；
 * 多台且没有缓存时不猜，界面显示「重新接入」，由用户决定。
 */
export async function ensureLocalComputerAccess(serverUrl: string): Promise<void> {
  const target = isTauri()
    ? await desktopTarget(serverUrl)
    : hasLocalRuntime()
      ? await androidTarget(serverUrl)
      : null
  if (!target) return
  const client = getClient()
  if (!client) return

  const cacheKey = CACHE_PREFIX + new URL(serverUrl).origin
  let computerId = Number(localStorage.getItem(cacheKey)) || null
  let computer: Computer | null = null

  if (computerId) {
    try {
      computer = await client.computer.get({ id: computerId })
    } catch {
      computerId = null
      localStorage.removeItem(cacheKey)
    }
  }

  if (!computerId && target.configured && target.computerId && target.configuredServerUrl) {
    if (sameLocalServer(target.configuredServerUrl, serverUrl)) computerId = target.computerId
  }

  if (!computerId) {
    const computers = await client.computer.list()
    if (computers.length === 1) {
      computerId = computers[0]!.id
      computer = computers[0]!
    } else if (computers.length === 0) {
      const created = await client.computer.create({ name: '本机' })
      computerId = created.computerId
    } else {
      return
    }
  }

  if (computer === null) computer = await client.computer.get({ id: computerId }).catch(() => null)

  // 本机接入器已经配置到这台电脑和这个服务器时，不要重新下发配置：
  // 手机版的 connectDaemon 会先停掉运行中的接入器再起新的，而服务端在旧实例
  // 断开前会以 4409 拒绝新实例，升级后会出现「已配置但接入器离线」。
  //
  // 唯一的例外：服务端从未见过这台电脑（lastSeenAt 为空）。这时的「已配置」是假的——
  // 本地 daemon-config.json 里的令牌不属于当前这个库（典型是数据库被重建），隧道会被
  // 服务端拒掉，界面永远停在「电脑未注册」。必须重新下发配置换一次令牌才能恢复。
  // 查不到电脑记录时不猜，按原来的「已配置」处理，避免网络抖动就把接入器重接一遍。
  const seenByServer = computer === null || computer.lastSeenAt !== null
  const alreadyConfigured =
    hasLocalRuntime() &&
    target.configured &&
    target.computerId !== null &&
    target.computerId === computerId &&
    target.configuredForThisServer === true &&
    seenByServer
  if (alreadyConfigured) {
    localStorage.setItem(cacheKey, String(computerId))
    return
  }

  const config = await client.computer.installConfig({ id: computerId })
  await target.applyConfig(config.installOptions[0]!.daemonInstallConfig)
  localStorage.setItem(cacheKey, String(computerId))
}
