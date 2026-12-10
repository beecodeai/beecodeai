import type { ControlPlaneStatus, LocalServerStatus, SharingStatus } from '@/services/control-plane'
import { isLocalBusinessUrl } from '@/services/local-computer'
import type { ConfiguredComputerState } from '@/services/remote-computer'
import { getServerUrl } from '@/services/server-url'

/** 控制面的状态口径（颜色、模式、本机服务状态）与各区块的判定；只放纯函数，不碰 React。 */

export type Tone = 'ok' | 'warn' | 'bad' | 'idle'
export type Mode = 'local' | 'remote'
export type LocalState =
  | 'running'
  | 'stopped'
  | 'not-installed'
  | 'installing'
  | 'starting'
  | 'failed'

export interface Failure {
  summary: string
  /** 标题下的一句：这次操作哪一步没有发生。 */
  description: string
  detail: string
}
export interface LocalFailure {
  kind: 'install' | 'start'
  detail: string
  /** 环境不支持托管 Docker：显示统一说明 + 安装指引，而不是一条泛化失败。 */
  envUnsupported?: boolean
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

export function urlIsLoopback(url: string): boolean {
  try {
    return isLoopback(new URL(url).hostname)
  } catch {
    return false
  }
}

export function parseOutput(output: string): { health?: boolean; taskState?: string } {
  if (!output) return {}
  try {
    return JSON.parse(output) as { health?: boolean; taskState?: string }
  } catch {
    return {}
  }
}

export function sharingHint(sharing: SharingStatus): string | null {
  if (!sharing.enabled) return null
  // 服务没起时状态只能落到「规则缺失」；先说出真实原因，否则按提示重开会一直失败。
  if (!sharing.iphlpsvcRunning) {
    return 'Windows 的端口转发服务（IP Helper）没有运行，其他设备暂时连不上；启动该服务后再试。'
  }
  switch (sharing.state) {
    case 'ready':
      return null
    case 'rules-missing':
      return '共享规则缺失，关闭后再开启一次。'
    case 'port-taken':
      return '监听端口被占用，关闭后再开启会换一个端口。'
    case 'firewall-missing':
      return '防火墙没有放行，其他设备暂时连不上。'
    default:
      return '共享状态未知，其他设备可能连不上。'
  }
}

export function searchText(
  state: LocalServerStatus['searchState'],
): { label: string; tone: Tone } | null {
  switch (state) {
    case 'normal':
      return { label: '正常', tone: 'ok' }
    case 'rebuilding':
      return { label: '正在重建', tone: 'warn' }
    case 'degraded':
      return { label: '部分可用', tone: 'warn' }
    case 'unavailable':
      return { label: '不可用', tone: 'bad' }
    default:
      return null
  }
}

export function readMode(
  explicit: string | null,
  status: ControlPlaneStatus,
  localServer: LocalServerStatus,
): Mode {
  const businessUrl = getServerUrl()
  const localUrl = localServer.publicUrl
  // 明确的本机入口（setup 的「在本机创建服务器」）：意图优先于地址归属。
  // 装不了时更要留在这里，否则用户既装不了也看不到安装指引。
  if (explicit === 'local') return 'local'
  if (businessUrl) return localUrl && isLocalBusinessUrl(businessUrl, localUrl) ? 'local' : 'remote'
  const daemonUrl = status.configured ? status.server_url : null
  if (daemonUrl) return localUrl && isLocalBusinessUrl(daemonUrl, localUrl) ? 'local' : 'remote'
  return explicit === 'remote' ? 'remote' : 'local'
}

/** 接入器已接入服务器：以隧道状态为准；health 只表示进程健康，服务器断开时仍是 true。 */
export function daemonConnected(status: ControlPlaneStatus): boolean {
  return status.register_state === 'registered' && parseOutput(status.output).health === true
}

export interface RemoteView {
  tone: Tone
  label: string
  title: string
  description: string
  action: 'stop' | 'start' | null
  linkState: 'online' | 'connecting' | 'starting' | 'offline'
  spinner?: boolean
  /** 已配置回读到的电脑（其他账号状态用于让 A 找到要删除的记录）。 */
  computer?: { name: string; id: number }
  /** 其他账号状态的归属显示名。 */
  owner?: string
}

export function remoteView(
  status: ControlPlaneStatus,
  starting: boolean,
  configuredState: ConfiguredComputerState | null,
): RemoteView {
  if (configuredState?.kind === 'other-server') {
    const host = (() => {
      try {
        return status.server_url ? new URL(status.server_url).host : null
      } catch {
        return null
      }
    })()
    return {
      tone: 'warn',
      label: parseOutput(status.output).health === true ? '运行中 · 未接入' : '已停止',
      title: host ? `这台电脑接入了 ${host}` : '这台电脑接入了另一台服务器',
      description: host
        ? `要改接到当前服务器，请先离开当前服务器（会断开与 ${host} 的接入），再重新登录接入。`
        : '要改接到当前服务器，请先离开当前服务器，再重新登录接入。',
      action: null,
      linkState: 'offline',
    }
  }
  if (configuredState?.kind === 'other') {
    const owner = configuredState.owner ?? '其他账号'
    return {
      tone: 'warn',
      label: parseOutput(status.output).health === true ? '运行中 · 其他账号' : '已停止',
      title: '这台电脑已接入其他账号',
      description: `由「${owner}」接入，当前账号不能管理。要让「${owner}」继续用这台电脑，直接退出当前账号；要用你的账号接入，请让「${owner}」在服务器的「我的 → 电脑」里删除这台电脑，然后离开当前服务器，重新登录接入。`,
      action: null,
      linkState: 'online',
      computer: { name: configuredState.name, id: configuredState.id },
      owner: configuredState.owner ?? '其他账号',
    }
  }
  if (configuredState?.kind === 'removed') {
    return {
      tone: 'bad',
      label: '运行中 · 未接入',
      title: '这台电脑已被移除',
      description: '在服务器的「我的 → 电脑」里重新添加，拿到新配置码后，离开这里重新接入。',
      action: null,
      linkState: 'offline',
    }
  }
  if (starting) {
    return {
      tone: 'warn',
      label: '正在启动',
      title: '接入器正在启动',
      description: '正在准备运行环境…',
      action: null,
      linkState: 'starting',
      spinner: true,
    }
  }
  const register = status.register_state
  if (register === 'deleted' || register === 'deleting') {
    return {
      tone: 'bad',
      label: '运行中 · 未接入',
      title: '这台电脑已被移除',
      description: '在服务器的「我的 → 电脑」里重新添加，拿到新配置码后，离开这里重新接入。',
      action: null,
      linkState: 'offline',
    }
  }
  if (register === 'blocked') {
    return {
      tone: 'bad',
      label: '运行中 · 未接入',
      title: '配置码已失效',
      description: '在服务器的「我的 → 电脑」里重新获取配置码，离开这里重新接入。',
      action: null,
      linkState: 'offline',
    }
  }
  if (register === 'superseded') {
    return {
      tone: 'warn',
      label: '运行中 · 未接入',
      title: '接入器需要重启',
      description: '停止后再启动，就能恢复。',
      action: 'stop',
      linkState: 'offline',
    }
  }
  const output = parseOutput(status.output)
  // 先看隧道状态：health 只表示接入器进程健康，服务器断开时仍是 true。
  // 先判 health 会把「正在接入服务器」显示成「已接入服务器」。
  if (register === 'registered') {
    return daemonConnected(status)
      ? {
          tone: 'ok',
          label: '运行中 · 已接入',
          title: '已接入服务器',
          description: '服务器可以给这台电脑派任务。',
          action: 'stop',
          linkState: 'online',
        }
      : {
          tone: 'idle',
          label: '已停止',
          title: '接入器已停止',
          description: '启动后，服务器可以继续给这台电脑派任务。',
          action: 'start',
          linkState: 'offline',
        }
  }
  if (register === 'registering' || register === 'retrying') {
    return {
      tone: 'warn',
      label: '运行中 · 接入中',
      title: '正在接入服务器',
      description: '网络恢复后会自动重连。',
      action: 'stop',
      linkState: 'connecting',
    }
  }
  if (output.taskState === 'Running') {
    return {
      tone: 'bad',
      label: '运行中 · 未接入',
      title: '连不上服务器',
      description: '网络恢复后会自动重试。',
      action: null,
      linkState: 'offline',
    }
  }
  return {
    tone: 'idle',
    label: '已停止',
    title: '接入器已停止',
    description: '启动后，服务器可以继续给这台电脑派任务。',
    action: 'start',
    linkState: 'offline',
  }
}
