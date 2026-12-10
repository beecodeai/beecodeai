//! Windows 计划任务服务的类型定义（任务定义、结果、依赖与选项）。
//!
//! 来源：拆分前的 `daemon-service-windows.ts` 第 45–62、77–174、199–203、638–643 行，逐行搬移，未改行为。

import type { DaemonRuntimeState } from '../../daemon-runtime-state'

export type WindowsTaskState = 'Absent' | 'Disabled' | 'Ready' | 'Running'

export interface WindowsDaemonServiceResult {
  service: string
  active: boolean
  /** 本次 install 是否注册/重注册了 Scheduled Task（false 表示定义一致，未触碰任务定义）。 */
  taskRegistered?: boolean
}

/** 一次本地 /api/daemon/status 探测的原始 body 与失败原因。 */
export interface WindowsLocalStatus {
  body: Record<string, unknown> | null
  port: number | null
  portError: string | null
  httpError: string | null
  httpStatus: number | null
}
export interface WindowsDaemonServiceStatus extends WindowsDaemonServiceResult {
  mode: 'scheduled-task'
  enabled: boolean
  taskState: WindowsTaskState
  health: boolean
  registered: boolean
  localStatus: WindowsLocalStatus
}

/** 原生命令执行结果；stdout 保留原始字节，供 UTF-16LE 解码。 */
export interface WindowsCommandResult {
  exitCode: number | null
  stdout: Buffer
  stderr: string
}

/** sh 风格 argv 命令执行器（argv[0] 为可执行文件）。 */
export type WindowsCommandRunner = (argv: string[]) => Promise<WindowsCommandResult>

/** schtasks /Query /XML 的解析结果。 */
export interface WindowsScheduledTask {
  exists: boolean
  enabled: boolean
  definition: WindowsRegisteredTaskDefinition | null
}

export interface WindowsDaemonServiceDependencies {
  executablePath: string
  desktopExecutablePath: string
  workingDirectory: string
  logPath: string
  taskName: string
  /** 本部署代号；卸载清共享规则时用来定位 sharing-<部署>.json，不从 taskName 反解析。 */
  deployment: string
  /** schtasks/taskkill 等原生命令执行器；以 argv 数组 mock，不再拼接 PowerShell 脚本。 */
  runCommand: WindowsCommandRunner
  /** 读取计划任务存在性、Enabled 与当前定义（一次 schtasks /Query /XML）。 */
  readTask: () => Promise<WindowsScheduledTask>
  /** 读取管理员模式设置；null 表示设置里没有 runAsAdmin，按当前任务 RunLevel 推导。 */
  readRunAsAdmin?: () => Promise<boolean | null>
  /** daemon install 迁移落盘；只在安装/用户显式切换时调用，读路径不写。 */
  writeRunAsAdmin?: (value: boolean) => Promise<void>
  readHealth: () => Promise<boolean>
  readRegistered?: () => Promise<boolean>
  /** 一次本地探测；提供时 status() 不再分别调用 readHealth/readRegistered。 */
  readLocalStatus?: (explicitPort?: number) => Promise<WindowsLocalStatus>
  /** 读 daemon.runtime.json（仅取 pid 做进程兜底清理）；缺失/损坏返回 null。 */
  readRuntimeState: () => DaemonRuntimeState | null
  /** 把 Task XML 写到临时文件并返回路径；缺省写系统临时目录。 */
  writeTaskXmlFile?: (xml: string) => Promise<string>
  /** daemon logs -f 的本地实现；缺省不可用。 */
  followLogFile?: (path: string, lineCount: number) => Promise<void>
  writeDeploymentMarker?: () => Promise<void>
  removeDeploymentMarker?: () => Promise<void>
}

export interface WindowsTaskScriptOptions {
  executablePath: string
  desktopExecutablePath: string
  workingDirectory: string
  logPath: string
  taskName: string
  /** 默认 Limited（新装零 UAC）；管理员模式显式传 Highest。 */
  runLevel?: 'Limited' | 'Highest'
}

/** Windows Scheduled Task 定义的结构化事实（唯一生成源，覆盖 XML 发出的全部字段）。 */
export interface WindowsTaskDefinition {
  taskName: string
  desktopExecutablePath: string
  arguments: string
  workingDirectory: string
  runLevel: string
  stopOnIdleEnd: boolean
  logonType: string
  triggerAtLogon: boolean
  startWhenAvailable: boolean
  allowStartIfOnBatteries: boolean
  dontStopIfGoingOnBatteries: boolean
  executionTimeLimitZero: boolean
  restartCount: number
  restartIntervalMinutes: number
  /**
   * 周期触发（TimeTrigger + Repetition）的分钟间隔；0 表示不启用周期触发。
   *
   * 用 TimeTrigger 而不是在 LogonTrigger 上挂 Repetition：实测登录触发器的重复调度
   * 要在该触发器真正触发后才开始，会话中途注册/重注册不会让它跑起来——那样 host 被杀后
   * 依然永远回不来，等于没改。
   */
  repetitionIntervalMinutes: number
  description: string
}

/**
 * 由 Task 参数派生结构化定义；generateWindowsTaskXml 与 daemon inspect
 * 的 definition 都从这里来，host 升级时用它比较是否按需重注册。
 * userId/triggerUserId 由生成器按当前用户动态写入，不入结构化定义。
 */
export interface WindowsRegisteredTaskDefinition extends WindowsTaskDefinition {
  userId: string
  triggerUserId: string
}
export interface WindowsDaemonServiceOptions {
  desktopExecutable?: string
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => boolean
}
