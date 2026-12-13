import { Capacitor, registerPlugin } from '@capacitor/core'
import { sameLocalServer } from '@/services/local-computer'

/**
 * 手机服务端版的本机控制面桥（Capacitor 自定义插件）。
 *
 * 只在 Android server 版注册；标准版、iOS、浏览器都没有这个插件，
 * 用 `hasLocalRuntime()` 判断能力，不靠平台猜测。
 * 对应桌面端的 `control-plane.ts`（Tauri 命令），两边都只是把原生状态交给页面。
 */

export type LocalServerState = 'idle' | 'installing' | 'running' | 'failed'
/** 这台手机的用法：server = 内置服务器（默认）；daemon = 只跑接入器接入已有服务器。 */
export type LocalHostMode = 'server' | 'daemon'
/**
 * 接入器和服务器的连接结论。
 * connecting = 还在连；offline = 查不到且不在重试窗口；deleted / credential 要退出后重新接入；
 * unknown = 旧服务端没有自读接口，无法确认。
 */
export type LocalDaemonLink =
  | 'online'
  | 'connecting'
  | 'offline'
  | 'blocked'
  | 'superseded'
  | 'deleted'
  | 'credential'
  | 'unknown'
export type LocalDaemonState = 'unconfigured' | 'starting' | 'running' | 'stopped'
/** 系统「自启动」引导的平台：huawei = 手机管家入口可用；default = 应用信息页。 */
export type LocalAutoStartPlatform = 'huawei' | 'default'
export type LocalAdbState =
  | 'not_ready'
  | 'off'
  | 'waiting_pair'
  | 'connected'
  | 'disconnected'
  | 'disabled'
  | 'searching'
  | 'needs_pair'
/** 虚拟屏幕的三态：off = 没建屏；on = 屏幕已打开；unsupported = Android < 13。 */
export type LocalScreenState = 'off' | 'on' | 'unsupported'
/** 浏览器状态；starting 覆盖建 WebView 和 :browser 进程被回收后的重启窗口。 */
export type LocalBrowserState = 'idle' | 'running' | 'starting' | 'unavailable' | 'unsupported'
/** 查看器来源：虚拟屏幕或浏览器。 */
export type LocalViewerSource = 'screen' | 'browser'

/**
 * 本机页两个画面入口的状态。
 *
 * 一次调用把设备控制、屏幕、浏览器放在同一个快照里，卡片第二行和上一行不会互相矛盾；
 * 不含 holder / 端口 / token，那些不下发页面。
 */
export interface LocalViewerStatus {
  deviceState: LocalAdbState
  screenState: LocalScreenState
  browserState: LocalBrowserState
}
/**
 * 共享存储的运行时权限状态（备份导出、智能体读写手机文件共用）。
 * granted = 读和写都已授予；prompt = 还能再弹系统授权框；denied = 系统不再弹框，只能去设置。
 */
export type LocalStoragePermissionState = 'granted' | 'prompt' | 'denied'

/** 地址按网络类型分类：蜂窝不出现，热点不靠地址段判断。 */
export type LocalAddressType = 'wifi' | 'ethernet' | 'usb' | 'hotspot' | 'vpn' | 'unknown'

export interface LocalAddress {
  /** 形如 http://192.168.1.10:23104，端口由构建决定 */
  url: string
  type: LocalAddressType
}

/** 无障碍服务状态：支持、系统已开启、服务已连接。 */
export interface LocalAccessibilityStatus {
  supported: boolean
  enabled: boolean
  connected: boolean
}

export interface LocalRuntimeStatus {
  /** 用法标记；旧版原生没有这个字段时按 server 处理。 */
  mode: LocalHostMode
  server: {
    state: LocalServerState
    /** 运行环境是否已安装（标记文件 + node）。 */
    installed: boolean
    /** 准备中的当前步骤或失败原因，直接展示给用户。 */
    detail: string
    /** 本机回环地址，带本构建的 Server 端口（例如 http://127.0.0.1:23104）。 */
    loopbackUrl?: string
    /** 当前实际 Server 端口；旧版原生没有这个字段。 */
    port?: number
    /** 该 deployment 的首选 Server 端口；与实际不同时展示占用提示。 */
    preferredPort?: number
    /** 其他设备可能连上的地址；空数组 = 仅本机。运行中才有。 */
    addresses: LocalAddress[]
    /** 服务端未初始化时的部署引导码。 */
    bootstrapCode: string | null
    search: 'ok' | 'degraded'
    /**
     * 数据库进程的存活状态，由 App 侧 watcher 给出，不经过 Server。
     * 旧原生没有这个字段：undefined 表示没读到，按 unknown 处理。
     */
    database?: 'up' | 'down' | 'unknown'
  }
  daemon: {
    state: LocalDaemonState
    detail: string
    computerId: number | null
    /** 接入器要连的地址；未配置为 null。 */
    serverUrl: string | null
    /** 服务器上的电脑名称；还没查到为 null。 */
    computerName: string | null
    /** 连接结论；还没查过为 null。 */
    link: LocalDaemonLink | null
    /** 连接结论对应的说明（电脑被删、凭证失效等）。 */
    linkDetail: string | null
  }
  adb: {
    available: boolean
    state: LocalAdbState
    detail: string
    paired: boolean
  }
  /**
   * 无障碍服务状态；旧版原生没有这个字段，页面按「不显示这一行」处理。
   * enabled 读系统无障碍列表，connected 是本进程里的服务实例。
   */
  accessibility?: LocalAccessibilityStatus
  /**
   * 系统对 App 子进程的数量清理（幽灵进程）是否已解除。
   * enabled 读系统设置，不依赖无线调试；writable 只表示现在能不能直接改。
   */
  phantomGuard: { enabled: boolean; writable: boolean }
  /** 系统是否已对本应用关闭电池优化；「后台运行」卡「已设置」的唯一判据。 */
  battery: { ignoring: boolean }
  /**
   * 用户是否允许开机自启；这是应用自己的开关，
   * 不代表系统「自启动」权限已允许（系统状态读不到）。
   */
  autoStart: boolean
  /** 系统「自启动」引导的平台；由原生按厂商和手机管家入口可用性归一化。 */
  autoStartPlatform: LocalAutoStartPlatform
  /** 共享存储的权限状态；文件访问卡只分「未开启 / 已开启」，这里决定按钮走申请还是去设置。 */
  storage: { state: LocalStoragePermissionState }
  /** 内置运行环境构建号。 */
  version: string
}

/** 一键导出的阶段：停止服务 / 打包数据（pg_dump）/ 写入文件 / 恢复服务。 */
export type LocalBackupPhase = 'stopping' | 'dumping' | 'writing' | 'restoring'
export type LocalBackupState = 'idle' | 'running' | 'done' | 'failed' | 'cancelled'
/** 结果：completed 正常；saved_service_down 文件已写完但服务没起来。 */
export type LocalBackupResult = 'completed' | 'saved_service_down'

export interface LocalBackupStatus {
  state: LocalBackupState
  phase: LocalBackupPhase | null
  progress: { processed: number; total: number }
  displayPath: string | null
  error: string | null
  lastResult: LocalBackupResult | null
}

/** 本机服务侧的一段诊断日志元信息：进页面只取这些，不搬正文。 */
export interface LocalLogSegment {
  key: string
  title: string
  bytes: number
  truncated: boolean
  missing: boolean
  /** 这一段读取失败的原因；读不到也保留段头，导出写进该段 entry。 */
  error?: string
  /** 该段首行 / 尾行时间（ISO），页面时间范围要覆盖全部段。 */
  oldest?: string
  newest?: string
}

/** 预览时的一段：正文只含最近 50 行，omitted 表示还有更早的行。 */
export interface LocalLogPreviewSegment extends LocalLogSegment {
  shownBytes: number
  omitted: boolean
  text: string
}

export interface LocalRuntimePlugin {
  /** 运行时状态快照；只读，不启动运行时。 */
  getRuntimeStatus(): Promise<LocalRuntimeStatus>
  /** 虚拟屏幕 / 浏览器状态；原生侧 1.5 秒超时后按不可用返回。 */
  getViewerStatus(): Promise<LocalViewerStatus>
  /** 只读：没画面时返回 null，不创建屏幕、不启动浏览器；原生侧 2 秒超时。 */
  startViewer(options: { source: LocalViewerSource }): Promise<{ streamUrl: string | null }>
  /** 停止编码、释放查看器；原生侧 2 秒超时。 */
  stopViewer(options: { source: LocalViewerSource }): Promise<void>
  startRuntime(): Promise<void>
  stopRuntime(): Promise<void>
  /**
   * 配置码接入：预校验 + enroll 成功后写配置并拉起接入器。
   * host=server 时只为本机服务器写接入器配置，不切接入模式。
   */
  connectDaemon(options: { code: string; host?: 'server' | 'daemon' }): Promise<{
    computerId: number
    name?: string
  }>
  /** 刷新电脑名称与连接结论；checked=false 表示服务端这次没查到（网络失败）。 */
  refreshDaemonInfo(): Promise<{
    computerId: number
    name: string
    link: LocalDaemonLink
    checked: boolean
    detail?: string
  }>
  startDaemon(): Promise<void>
  stopDaemon(): Promise<void>
  /** 原生插件形状：参数挂在 component 字段上，宿主按它校验。 */
  restartComponent(options: { component: 'database' | 'search' | 'daemon' }): Promise<void>
  uninstallDaemon(): Promise<void>
  refreshAdb(): Promise<void>
  openDeveloperSettings(): Promise<void>
  /** 打开系统「无障碍」设置；不能代开服务，只给用户入口。 */
  openAccessibilitySettings(): Promise<void>
  /** 打开本应用的电池优化设置页（MIUI 落在「电量详情 → 省电策略」）。 */
  openBatterySettings(): Promise<void>
  /** 写开机自启开关；只写偏好，不启停服务。 */
  setAutoStart(options: { enabled: boolean }): Promise<void>
  /** 打开系统「自启动」设置；平台由原生判断，不传参。 */
  openAutoStartSettings(): Promise<void>
  /** 申请文件访问权限；返回时系统弹窗已关闭，结果用 getStatus 重读。 */
  requestFileAccess(): Promise<void>
  pairAdb(options: { code: string }): Promise<void>
  enableAdb(): Promise<void>
  disableAdb(): Promise<void>
  /** 解除 / 恢复系统对 App 子进程的数量清理；返回回读后的真实值。无线调试未连上时 reject。 */
  setPhantomGuard(options: { enabled: boolean }): Promise<{ enabled: boolean }>
  /** 本机服务侧诊断日志的元信息：9 段，不含正文。 */
  readLogs(): Promise<{ segments: LocalLogSegment[] }>
  /** 预览：9 段，每段最近 50 行；读不到的段带 error。 */
  readLogPreview(): Promise<{ segments: LocalLogPreviewSegment[] }>
  /** 由 JS 指定文件，原生只读首行 / 尾行，返回客户端日志的时间范围。 */
  readLogEdgeLines(options: { files: string[] }): Promise<{
    oldest: string | null
    newest: string | null
  }>
  /** 把客户端段与本机服务日志打成 zip，存进系统「下载」。 */
  exportLogArchive(options: {
    clientText: string
    clientBytes: number
    clientShownBytes: number
    clientTruncated: boolean
    clientError?: string
  }): Promise<{
    status: string
    uri: string
    filename: string
    bytes: number
    format: string
  }>
  exportBackup(options: { password: string }): Promise<void>
  getBackupStatus(): Promise<LocalBackupStatus>
  /** 返回是否受理：false 表示没有导出在跑，或文件已写完不能再取消。 */
  cancelBackup(): Promise<{ cancelled: boolean }>
  openAppSettings(): Promise<void>
}

const LocalRuntime = registerPlugin<LocalRuntimePlugin>('LocalRuntime')
/** 自定义事件不在插件接口里，单独收窄监听签名，避免整段 any。 */
const BackupEvents = LocalRuntime as unknown as {
  addListener(
    event: 'backupProgress' | 'backupResult',
    listener: (status: LocalBackupStatus) => void,
  ): Promise<{ remove(): Promise<void> }>
}

/** 旧 native 没有 loopbackUrl 时的回退地址；新版本由原生按构建端口上报。 */
const LEGACY_LOCAL_SERVER_URL = 'http://127.0.0.1:9630'
/** 最近一次 status() 读到的本机回环地址；启动对账/错误页在没有 status 时也能判断。 */
let knownLocalServerUrl: string | null = null

/** 把原生状态里的本机回环地址规范化；旧 native 缺字段时退回旧固定地址。 */
export function resolveLocalServerUrl(server: { loopbackUrl?: string }): string {
  return server.loopbackUrl || LEGACY_LOCAL_SERVER_URL
}

/** 当前设备是否具备本机服务端/接入器能力（只有 Android server 版有）。 */
export function hasLocalRuntime(): boolean {
  if (!Capacitor.isNativePlatform()) return false
  return Capacitor.isPluginAvailable('LocalRuntime')
}

/**
 * 当前服务器是否就是本机服务端。
 *
 * 复用桌面同一个 sameLocalServer（含端口）：App 自己写的是回环地址；
 * 也可能命中插件上报的任一局域网 / 私有网络地址。不按主机名硬判，
 * 那会把 127.0.0.1:8080 也当成自己的服务端。
 */
export function isLocalServerUrl(
  url: string | null | undefined,
  addresses?: LocalAddress[] | null,
  loopbackUrl?: string | null,
): boolean {
  if (!url) return false
  if (sameLocalServer(url, loopbackUrl ?? knownLocalServerUrl ?? LEGACY_LOCAL_SERVER_URL))
    return true
  return (addresses ?? []).some((address) => sameLocalServer(url, address.url))
}

function ensureAvailable(): void {
  if (!hasLocalRuntime()) throw new Error('当前设备不支持本机服务')
}

export const localRuntime = {
  status: async (): Promise<LocalRuntimeStatus> => {
    ensureAvailable()
    const status = await LocalRuntime.getRuntimeStatus()
    knownLocalServerUrl = resolveLocalServerUrl(status.server)
    return status
  },
  /** 两个画面入口的状态；读不到时页面按未打开 / 未运行 / 不可用展示。 */
  viewerStatus: async (): Promise<LocalViewerStatus> => {
    ensureAvailable()
    return LocalRuntime.getViewerStatus()
  },
  /** 拿查看器的流地址；null = 现在没有画面（未打开 / 未运行 / 不可用 / 不支持）。 */
  startViewer: async (source: LocalViewerSource): Promise<string | null> => {
    ensureAvailable()
    const result = await LocalRuntime.startViewer({ source })
    return result?.streamUrl ?? null
  },
  stopViewer: async (source: LocalViewerSource): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.stopViewer({ source })
  },
  startServer: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.startRuntime()
  },
  stopServer: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.stopRuntime()
  },
  connectDaemon: async (code: string, host: 'server' | 'daemon' = 'daemon') => {
    ensureAvailable()
    return LocalRuntime.connectDaemon({ code, host })
  },
  refreshComputerInfo: async () => {
    ensureAvailable()
    return LocalRuntime.refreshDaemonInfo()
  },
  restartComponent: async (component: 'database' | 'search' | 'daemon'): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.restartComponent({ component })
  },
  startDaemon: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.startDaemon()
  },
  stopDaemon: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.stopDaemon()
  },
  uninstallDaemon: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.uninstallDaemon()
  },
  refreshAdb: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.refreshAdb()
  },
  openDeveloperSettings: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.openDeveloperSettings()
  },
  openAccessibilitySettings: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.openAccessibilitySettings()
  },
  openBatterySettings: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.openBatterySettings()
  },
  setAutoStart: async (enabled: boolean): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.setAutoStart({ enabled })
  },
  openAutoStartSettings: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.openAutoStartSettings()
  },
  requestFileAccess: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.requestFileAccess()
  },
  pairAdb: async (code: string): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.pairAdb({ code })
  },
  enableAdb: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.enableAdb()
  },
  disableAdb: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.disableAdb()
  },
  setPhantomGuard: async (enabled: boolean): Promise<{ enabled: boolean }> => {
    ensureAvailable()
    return LocalRuntime.setPhantomGuard({ enabled })
  },
  readLogs: async (): Promise<{ segments: LocalLogSegment[] }> => {
    ensureAvailable()
    return LocalRuntime.readLogs()
  },
  readLogPreview: async (): Promise<{ segments: LocalLogPreviewSegment[] }> => {
    ensureAvailable()
    return LocalRuntime.readLogPreview()
  },
  readLogEdgeLines: async (options: { files: string[] }) => {
    ensureAvailable()
    return LocalRuntime.readLogEdgeLines(options)
  },
  exportLogArchive: async (options: {
    clientText: string
    clientBytes: number
    clientShownBytes: number
    clientTruncated: boolean
    clientError?: string
  }) => {
    ensureAvailable()
    return LocalRuntime.exportLogArchive(options)
  },
  backupExport: async (password: string): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.exportBackup({ password })
  },
  backupStatus: async (): Promise<LocalBackupStatus> => {
    ensureAvailable()
    return LocalRuntime.getBackupStatus()
  },
  backupCancel: async (): Promise<{ cancelled: boolean }> => {
    ensureAvailable()
    return LocalRuntime.cancelBackup()
  },
  openAppSettings: async (): Promise<void> => {
    ensureAvailable()
    await LocalRuntime.openAppSettings()
  },
  /** 导出进度与结果事件；返回注销函数，页面卸载时调用。 */
  onBackupChange: (handler: (status: LocalBackupStatus) => void): (() => void) => {
    if (!hasLocalRuntime()) return () => undefined
    const handles = [
      BackupEvents.addListener('backupProgress', handler),
      BackupEvents.addListener('backupResult', handler),
    ]
    return () => {
      for (const handle of handles) void handle.then((item) => item.remove())
    }
  },
}
