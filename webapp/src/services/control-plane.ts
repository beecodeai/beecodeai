import { tauriInvoke } from '@/services/tauri-invoke'
import { isTauri } from '@/utils/platform'

/** Tauri gui/mod.rs 的 UiStatus 序列化结果（字段名保持 Rust snake_case）。 */
export interface ControlPlaneStatus {
  configured: boolean
  server_url: string | null
  computer_id: number | null
  output: string
  register_state: string | null
  startup_error: string | null
  elevated: boolean | null
  /** 已安装守护进程的构建号（运行中的上报优先，否则读安装的二进制）。 */
  daemon_build_id: string | null
}

/** Tauri gui/update.rs 的序列化结果（camelCase）。 */
export interface UpdateStatus {
  currentVersion: string
  pendingVersion: string | null
  supported: boolean
  reason: string | null
  feedConfigured: boolean
  feedReason: string | null
  /** 更新源不可用原因：missing（没配 Server）/ invalid（地址不合法）。 */
  feedErrorKind: string | null
}

export interface UpdateCheckResult {
  availableVersion: string | null
}

export interface UpdateDownloadResult {
  version: string
}

/** Tauri gui/mod.rs HostSettingsView（camelCase）。 */
export interface HostSettings {
  supported: boolean
  keepAwake: boolean
  runAsAdmin: boolean
  canRunAsAdmin: boolean
}

/** 本机服务端的 Docker 状态（gui/local_server.rs）。 */
export interface LocalServerDockerStatus {
  found: boolean
  running: boolean
  compose: boolean
  detail: string
}

/** 本机服务端的 WSL 状态（仅 Windows）。 */
export interface LocalServerWslStatus {
  available: boolean
  distro: string
  /** 默认发行版当前是 Stopped：这次没进 WSL，安装/运行状态都读不到。 */
  stopped: boolean
}

/** 本机服务端状态：环境 + 安装结果 + 服务端 health。 */
export interface LocalServerStatus {
  ready: boolean
  guidance: string
  wsl: LocalServerWslStatus | null
  docker: LocalServerDockerStatus
  installed: boolean
  running: boolean
  initialized: boolean | null
  serverBuildId: string | null
  publicUrl: string | null
  localOnly: boolean
  bootstrapCode: string | null
  deployment: string
  error: string | null
}

/**
 * 共享健康状态（gui/lan_sharing.rs SharingState）。
 *
 * off/ready 之外都是未就绪的原因：判定顺序在 Rust 侧，界面只按它出文案。
 */
export type SharingState =
  | 'off'
  | 'ready'
  | 'wsl-stopped'
  | 'starting'
  | 'relay-missing'
  | 'rules-missing'
  | 'port-taken'
  | 'firewall-missing'
  | 'unknown'

/** 局域网共享状态（gui/sharing.rs）。 */
export interface SharingStatus {
  supported: boolean
  visible: boolean
  /** 开关状态：本部署有暴露规则（侧车记录或带代号的放行规则）。 */
  enabled: boolean
  /** 健康状态：enabled 为真时用它决定说明文案。 */
  state: SharingState
  listenPort: number
  lanUrl: string | null
  firewallAllowed: boolean
  blockedByRule: boolean
  iphlpsvcRunning: boolean
  serverPresent: boolean
  error: string | null
}

/** gui/mod.rs read_logs 的单个日志文件（只含尾部内容）。 */
export interface LogFileView {
  name: string
  size: number
  truncated: boolean
  text: string
}

/** gui/mod.rs read_logs 的返回值。 */
export interface LogExport {
  dir: string
  files: LogFileView[]
}

/** 控制面「本机」与 Tauri 命令的唯一封装；命令清单见 gui/mod.rs、gui/update.rs。 */
export const controlPlane = {
  status: () => tauriInvoke<ControlPlaneStatus>('status'),
  saveConfig: (daemonInstallConfig: string) =>
    tauriInvoke<string>('save_config', { daemonInstallConfig }),
  hostSettings: () => tauriInvoke<HostSettings>('host_settings'),
  setKeepAwake: (enabled: boolean) => tauriInvoke<void>('set_keep_awake', { enabled }),
  setRunAsAdmin: (enabled: boolean) => tauriInvoke<string>('set_run_as_admin', { enabled }),
  startDaemon: () => tauriInvoke<string>('start_daemon'),
  stopDaemon: () => tauriInvoke<string>('stop_daemon'),
  uninstallDaemon: () => tauriInvoke<void>('uninstall_daemon'),
  restartDaemon: () => tauriInvoke<string>('restart_daemon'),
  quitDaemon: () => tauriInvoke<void>('quit_daemon'),
  readLogs: () => tauriInvoke<LogExport>('read_logs'),
  updateStatus: () => tauriInvoke<UpdateStatus>('update_status'),
  checkUpdate: () => tauriInvoke<UpdateCheckResult>('update_check'),
  downloadUpdate: () => tauriInvoke<UpdateDownloadResult>('update_download'),
  applyUpdate: () => tauriInvoke<void>('update_apply'),
  localServerStatus: () => tauriInvoke<LocalServerStatus>('local_server_status'),
  localServerInstall: () => tauriInvoke<LocalServerStatus>('local_server_install'),
  localServerStop: () => tauriInvoke<LocalServerStatus>('local_server_stop'),
  localServerStart: () => tauriInvoke<LocalServerStatus>('local_server_start'),
  openLocalServerWebview: (url: string) => tauriInvoke<void>('open_local_server_webview', { url }),
  sharingStatus: () => tauriInvoke<SharingStatus>('local_server_sharing_status'),
  enableSharing: () => tauriInvoke<SharingStatus>('local_server_sharing_enable'),
  disableSharing: () => tauriInvoke<SharingStatus>('local_server_sharing_disable'),
  startIpHelper: () => tauriInvoke<SharingStatus>('local_server_sharing_start_iphlpsvc'),
}

/** 订阅安装日志（Rust 侧 local-server-log 事件）。返回取消订阅函数。 */
export async function listenLocalServerLog(handler: (line: string) => void): Promise<() => void> {
  if (!isTauri()) return () => undefined
  const { listen } = await import('@tauri-apps/api/event')
  return listen<{ line: string }>('local-server-log', (event) => handler(event.payload.line))
}
