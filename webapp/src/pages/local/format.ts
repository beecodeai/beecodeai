import type { LocalAdbState, LocalDaemonState, LocalServerState } from '@/services/local-runtime'

export type StatusTone = 'ok' | 'warn' | 'bad' | 'idle'

export interface StatusSummary {
  label: string
  tone: StatusTone
}

export function serverSummary(state: LocalServerState): StatusSummary {
  switch (state) {
    case 'installing':
      return { label: '正在准备运行环境…', tone: 'warn' }
    case 'running':
      return { label: '运行中', tone: 'ok' }
    case 'failed':
      return { label: '启动失败', tone: 'bad' }
    default:
      return { label: '未启动', tone: 'idle' }
  }
}

export function daemonSummary(state: LocalDaemonState): StatusSummary {
  switch (state) {
    case 'starting':
      return { label: '正在连接…', tone: 'warn' }
    case 'running':
      return { label: '运行中 · 已连接', tone: 'ok' }
    case 'stopped':
      return { label: '已停止', tone: 'bad' }
    default:
      return { label: '未配置', tone: 'idle' }
  }
}

export function adbSummary(
  available: boolean,
  state: LocalAdbState,
  serverRunning: boolean,
): StatusSummary {
  if (!available)
    return serverRunning
      ? { label: '当前运行环境缺少设备控制组件', tone: 'idle' }
      : { label: '运行环境未就绪', tone: 'idle' }
  switch (state) {
    case 'connected':
      return { label: '已连接', tone: 'ok' }
    case 'waiting_pair':
      return { label: '等待配对', tone: 'warn' }
    case 'off':
      return { label: '未开启', tone: 'idle' }
    case 'not_ready':
      return { label: '运行环境未就绪', tone: 'idle' }
    default:
      return { label: '未连接', tone: 'warn' }
  }
}

export function serverTypeLabel(url: string | null, isLocal: boolean): string {
  if (!url) return '未选择'
  return isLocal ? '本机服务器' : '远程服务器'
}

/** 「进入」只在运行中、还没选服务器时出现；已选本机但没进业务时用「重新连接」。 */
export function entryAction(options: {
  serverState: LocalServerState
  currentUrl: string | null
  isLocalUrl: boolean
  appReady: boolean
}): 'enter' | 'reconnect' | null {
  if (options.serverState !== 'running') return null
  if (!options.currentUrl) return 'enter'
  if (options.isLocalUrl && !options.appReady) return 'reconnect'
  return null
}
/** 构建号 `YYYYMMDDHHMMSS-12hex` 只展示日期，避免把内部 ID 直接摊给用户。 */
export function runtimeVersionLabel(buildId: string | null | undefined): string {
  if (!buildId) return '—'
  const match = /^(\d{4})(\d{2})(\d{2})\d{6}-[0-9a-f]{12}$/.exec(buildId)
  return match ? `${match[1]}.${match[2]}.${match[3]}` : '开发版'
}
