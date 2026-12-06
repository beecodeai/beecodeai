/**
 * 桌面端 — daemon 升级代理的 CLI 侧能力（安装 / 服务定义 / 状态）
 *
 * 运行期已迁到 Rust：`beecodeai-desktop tick --data-root <dataRoot>`，由 systemd timer /
 * launchd 按 DESKTOP_TICK_INTERVAL_SECONDS 周期拉起。本模块只保留 CLI 侧职责：
 * - 服务定义生成（systemd unit/timer、launchd plist）与 root-owned 连接事实副本
 * - `daemon inspect` 的服务定义组装（复用 daemon 服务定义生成器）
 * - 桌面端安装/卸载（Linux systemd / macOS launchd）
 * - 桌面端运维状态读取（`daemon status`）
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { decode as decodeToon } from '@toon-format/toon'
import { getEnvSuffixFor, linuxServiceName, macosServiceLabel } from '../env-config'
import { escapeSystemdPath, generateServiceFile, quoteSystemdWord } from './daemon-service-linux'
import { macosLogName, macosLogsDir, macosPlistPath } from './daemon-service-macos'
import {
  generateWindowsTaskXml,
  resolveWindowsDesktopExecutable,
  type WindowsTaskDefinition,
  windowsTaskDefinition,
  windowsTaskName,
} from './daemon-service-windows'
import { buildLaunchDaemonEnvironment, generateLaunchDaemonPlist } from './launch-daemon'
import { operationFailed } from './runtime'

const DESKTOP_BINARY_ROOT = '/usr/local/libexec'
const DESKTOP_CONFIG_DIR = '/etc/beecodeai'
const SYSTEMD_UNIT_DIR = '/etc/systemd/system'
const MACOS_LAUNCH_DAEMON_DIR = '/Library/LaunchDaemons'

/** 部署数据根目录名前缀：`~/.beecodeai-<代号>`。 */
const DATA_ROOT_PREFIX = '.beecodeai'
const DEPLOYMENT_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/

/**
 * 从 data-root 目录名推导部署代号（唯一来源，不读 BEECODEAI_ENV）。
 *
 * 与 env-config 的 getDeploymentDir 互为逆运算：`~/.beecodeai-<代号>` → <代号>。
 */
export function deploymentFromDataRoot(dataRoot: string): string {
  const name = basename(resolve(dataRoot))
  let code: string
  if (name.startsWith(`${DATA_ROOT_PREFIX}-`)) code = name.slice(DATA_ROOT_PREFIX.length + 1)
  else
    throw operationFailed(
      `invalid daemon data root "${dataRoot}" (expected directory named ${DATA_ROOT_PREFIX}-<deployment>)`,
    )
  if (!DEPLOYMENT_CODE_PATTERN.test(code)) {
    throw operationFailed(`invalid deployment code "${code}" derived from data root "${dataRoot}"`)
  }
  return code
}

export interface DesktopPaths {
  dataRoot: string
  deployment: string
  /** 用户态连接配置：<dataRoot>/daemon-config.json（含 secret，owner=安装用户）。 */
  userConfigPath: string
  /** 本部署 daemon 二进制：<dataRoot>/bin/beecodeai。 */
  daemonBinaryPath: string
}

/** 由 `--data-root` 派生桌面端所需路径与部署代号（`daemon inspect` 仍使用）。 */
export function resolveDesktopPaths(dataRoot: string): DesktopPaths {
  const resolved = resolve(dataRoot)
  const deployment = deploymentFromDataRoot(resolved)
  return {
    dataRoot: resolved,
    deployment,
    userConfigPath: join(resolved, 'daemon-config.json'),
    daemonBinaryPath: join(resolved, 'bin', 'beecodeai'),
  }
}

// ─── 桌面端制品路径（Linux） ───────────────────────────────────────

/** systemd 单元名前缀：beecodeai-desktop[-<代号>]。 */
export function desktopUnitBase(deployment: string): string {
  // 复用 daemon 的部署后缀口径：一律 -<代号>。
  return `beecodeai-desktop${getEnvSuffixFor(deployment)}`
}

export function desktopBinaryDir(deployment: string): string {
  return join(DESKTOP_BINARY_ROOT, desktopUnitBase(deployment))
}

export function desktopBinaryPath(deployment: string): string {
  return join(desktopBinaryDir(deployment), 'beecodeai-desktop')
}

export function desktopServiceFile(deployment: string): string {
  return join(SYSTEMD_UNIT_DIR, `${desktopUnitBase(deployment)}.service`)
}

export function desktopTimerFile(deployment: string): string {
  return join(SYSTEMD_UNIT_DIR, `${desktopUnitBase(deployment)}.timer`)
}

export function desktopConfigFile(deployment: string): string {
  return join(DESKTOP_CONFIG_DIR, `${desktopUnitBase(deployment)}.json`)
}

/** 已装 daemon 二进制的升级备份路径：<binary>.bak。 */
function daemonBinaryBackupPath(binaryPath: string): string {
  return `${binaryPath}.bak`
}

// ─── 桌面端制品路径（macOS） ───────────────────────────────────────

/** LaunchDaemon label：com.beecodeai.desktop.<代号>.tick（与 App bundle identifier 区分）。 */
export function desktopLaunchDaemonLabel(deployment: string): string {
  return `com.beecodeai.desktop.${deployment}.tick`
}

/** system plist 路径：/Library/LaunchDaemons/com.beecodeai.desktop.<代号>.tick.plist。 */
export function desktopLaunchDaemonPlistPath(deployment: string): string {
  return join(MACOS_LAUNCH_DAEMON_DIR, `${desktopLaunchDaemonLabel(deployment)}.plist`)
}

/** 日志文件名前缀：beecodeai-desktop[-<代号>]。 */
export function desktopLogName(deployment: string): string {
  return desktopUnitBase(deployment)
}

// ─── 桌面端服务定义 ────────────────────────────────────────────────

/**
 * host tick 的周期间隔（秒），Linux timer 与 macOS StartInterval 共用这一个值。
 *
 * 每轮要做 root-tick 回收、配置自愈、未提交升级 recover、探针和一次 `desktop/sync`
 * （Server 每次都要锁电脑行并写 `daemonLastSyncAt`），10s 周期对空闲机器是纯浪费。
 * 自动升级早已按轮次推进（首轮 10 分钟，之后翻倍封顶 24 小时），收敛速度不由 tick 决定；
 * 唯一对时延敏感的是手动升级：界面等 5 分钟，60s 周期留 4 分钟给下载安装。
 */
const DESKTOP_TICK_INTERVAL_SECONDS = 60

/**
 * 服务定义：oneshot、root、跑一次 `beecodeai-desktop tick --data-root`。
 *
 * Linux/macOS 的接入器由 systemd/launchd 管理，桌面端只做一轮维护；WorkingDirectory 固定到 data-root，
 * 避免 oneshot 继承 systemd 的默认 cwd。
 */
export function generateDesktopServiceFile(options: {
  executablePath: string
  dataRoot: string
  deployment: string
}): string {
  const execStart = [options.executablePath, 'tick', '--data-root', options.dataRoot]
    .map(quoteSystemdWord)
    .join(' ')
  return `[Unit]
Description=BeeCodeAI Desktop (${options.deployment})
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=root
WorkingDirectory=${escapeSystemdPath(options.dataRoot)}
ExecStart=${execStart}
TimeoutStartSec=0
`
}

/** timer 定义：开机 10s 后首跑，之后每 DESKTOP_TICK_INTERVAL_SECONDS 秒触发一次。 */
export function generateDesktopTimerFile(deployment: string): string {
  const unit = desktopUnitBase(deployment)
  return `[Unit]
Description=BeeCodeAI Desktop Timer (${deployment})

[Timer]
OnBootSec=10s
OnUnitActiveSec=${DESKTOP_TICK_INTERVAL_SECONDS}s
AccuracySec=1s
Unit=${unit}.service

[Install]
WantedBy=timers.target
`
}

/**
 * LaunchDaemon 定义（macOS）：以 root 运行、RunAtLoad + StartInterval 同 timer 周期、
 * 不设 KeepAlive（oneshot 跑完即退，由 StartInterval 周期拉起）。
 */
export function generateDesktopLaunchDaemonPlist(options: {
  executablePath: string
  dataRoot: string
  deployment: string
  stdoutPath: string
  stderrPath: string
}): string {
  return generateLaunchDaemonPlist({
    label: desktopLaunchDaemonLabel(options.deployment),
    cwd: options.dataRoot,
    home: '/',
    executablePath: options.executablePath,
    programArguments: ['tick', '--data-root', options.dataRoot],
    keepAlive: false,
    startInterval: DESKTOP_TICK_INTERVAL_SECONDS,
    stdoutPath: options.stdoutPath,
    stderrPath: options.stderrPath,
    environment: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    },
  })
}

// ─── root-owned 连接事实副本 ──────────────────────────────────────

export interface DesktopConnectionConfig {
  serverUrl: string
  computerId: number
  computerToken: string
  deployment: string
  dataRoot: string
}

/** 序列化 root-owned 连接事实副本（供桌面端配置自愈；含 token，必须 0600）。 */
export function serializeDesktopConfig(config: DesktopConnectionConfig): string {
  return `${JSON.stringify(config)}\n`
}

// ─── daemon inspect：服务定义组装 ─────────────────────────────────

export type ServiceKind = 'systemd' | 'launchd' | 'windows'

export interface ServiceInspection {
  kind: ServiceKind
  name: string
  path: string
  content: string
  /** Windows 结构化 Task 定义（可选）；桌面端用它判断是否按需重注册。 */
  definition?: WindowsTaskDefinition
}

export interface InspectAccount {
  user: string
  group: string
  home: string
  shell: string
}

/**
 * 组装本部署 daemon 服务定义（供桌面端在升级时比对/reload）。
 *
 * content 直接复用平台服务定义生成器；inspect 不解析既有定义文件，
 * 也不从既有定义回读字段（显式 --port 等安装期参数不在 inspect 合同内）。
 */
export function buildServiceInspection(options: {
  platform: NodeJS.Platform
  deployment: string
  dataRoot: string
  installRoot?: string
  desktopExecutable?: string
  account?: InspectAccount
  /** Windows：管理员模式的有效 RunLevel；缺省 Limited。 */
  runLevel?: 'Limited' | 'Highest'
}): ServiceInspection {
  const { platform, deployment, dataRoot } = options
  if (platform === 'linux') {
    const account = options.account
    if (!account) throw operationFailed('linux service inspection requires the install account')
    const name = linuxServiceName(deployment)
    return {
      kind: 'systemd',
      name,
      path: join(SYSTEMD_UNIT_DIR, `${name}.service`),
      content: generateServiceFile({
        cwd: dataRoot,
        executablePath: join(dataRoot, 'bin', 'beecodeai'),
        user: account.user,
        group: account.group,
        deployment,
      }),
    }
  }
  if (platform === 'darwin') {
    const account = options.account
    if (!account) throw operationFailed('macOS service inspection requires the install account')
    const label = macosServiceLabel(deployment)
    const logsDir = macosLogsDir(deployment, account.home)
    const logName = macosLogName(deployment)
    return {
      kind: 'launchd',
      name: label,
      path: macosPlistPath(deployment),
      content: generateLaunchDaemonPlist({
        label,
        cwd: dataRoot,
        home: account.home,
        executablePath: join(dataRoot, 'bin', 'beecodeai'),
        user: account.user,
        group: account.group,
        stdoutPath: join(logsDir, `${logName}.out.log`),
        stderrPath: join(logsDir, `${logName}.err.log`),
        environment: buildLaunchDaemonEnvironment({}, account.home, deployment, {
          user: account.user,
          shell: account.shell,
        }),
      }),
    }
  }
  if (platform === 'win32') {
    const root = options.installRoot ?? dirname(process.execPath)
    const taskOptions = {
      executablePath: join(root, 'beecodeai.exe'),
      desktopExecutablePath: resolveWindowsDesktopExecutable({
        explicit: options.desktopExecutable,
        envValue: process.env.BEECODEAI_DESKTOP_BINARY,
        deployment,
        installRoot: root,
        localAppData: process.env.LOCALAPPDATA,
      }),
      workingDirectory: root,
      logPath: join(root, 'logs', 'daemon.log'),
      taskName: windowsTaskName(deployment),
      runLevel: options.runLevel,
    }
    return {
      kind: 'windows',
      name: windowsTaskName(deployment),
      path: windowsTaskName(deployment),
      content: generateWindowsTaskXml(taskOptions),
      definition: windowsTaskDefinition(taskOptions),
    }
  }
  throw operationFailed(`daemon inspect is not supported on platform: ${platform}`)
}

/** 由 data-root owner 解析 Linux 安装账号（安装时已 chown）。 */
export function resolveLinuxAccountByUid(
  uid: number,
  readPasswd: (uid: number) => string = defaultReadPasswd,
  readGroup: (gid: number) => string = defaultReadGroup,
): InspectAccount {
  const fields = readPasswd(uid).trim().split(':')
  if (fields.length < 7) throw operationFailed(`invalid passwd entry for uid ${uid}`)
  const user = fields[0] ?? ''
  const gid = Number(fields[3])
  const home = fields[5] ?? ''
  const shell = fields[6] ?? ''
  if (!user || !Number.isSafeInteger(gid) || gid < 0 || !isAbsolute(home)) {
    throw operationFailed(`invalid passwd entry for uid ${uid}`)
  }
  const group = (readGroup(gid).trim().split(':')[0] ?? '').trim()
  if (!group) throw operationFailed(`invalid group entry for gid ${gid}`)
  return { user, group, home, shell }
}

function defaultReadPasswd(uid: number): string {
  return execFileSync('getent', ['passwd', String(uid)], { encoding: 'utf8' })
}

function defaultReadGroup(gid: number): string {
  return execFileSync('getent', ['group', String(gid)], { encoding: 'utf8' })
}

// ─── 桌面端安装 / 卸载（Linux） ────────────────────────────────────

export interface LinuxDesktopServiceDependencies {
  /** 复制 release 二进制为 root-owned 桌面端副本（安装期以 root 运行）。 */
  copyExecutable(source: string, destination: string): Promise<void>
  /** root-owned 原子写文件（mode 0644 定义 / 0600 配置）。 */
  writeRootFile(path: string, content: string, mode: number): Promise<void>
  /** 安装期以 root 直接调用 systemctl。 */
  runSystemctl(args: string[]): Promise<void>
  /** 卸载期可能以非 root 运行，经 sudo 调用 systemctl / rm。 */
  runSudo(args: string[]): Promise<void>
  removeFiles(paths: string[]): Promise<void>
  removeDirectory(path: string): Promise<void>
  exists(path: string): Promise<boolean>
}

export interface LinuxDesktopInstallResult {
  binary: string
  service: string
  timer: string
  config: string
}

/** Linux 桌面端安装/卸载。install 幂等（覆盖写 + enable --now），uninstall 幂等（缺失即跳过）。 */
export class LinuxDesktopService {
  constructor(
    private readonly deployment: string,
    private readonly dependencies: LinuxDesktopServiceDependencies,
  ) {}

  async install(
    input: {
      dataRoot: string
      sourceExecutable: string
      config: DesktopConnectionConfig
    },
    options: { start?: boolean } = {},
  ): Promise<LinuxDesktopInstallResult> {
    const binary = desktopBinaryPath(this.deployment)
    await this.dependencies.copyExecutable(input.sourceExecutable, binary)
    await this.dependencies.writeRootFile(
      desktopServiceFile(this.deployment),
      generateDesktopServiceFile({
        executablePath: binary,
        dataRoot: input.dataRoot,
        deployment: this.deployment,
      }),
      0o644,
    )
    await this.dependencies.writeRootFile(
      desktopTimerFile(this.deployment),
      generateDesktopTimerFile(this.deployment),
      0o644,
    )
    await this.dependencies.writeRootFile(
      desktopConfigFile(this.deployment),
      serializeDesktopConfig(input.config),
      0o600,
    )
    await this.dependencies.runSystemctl(['daemon-reload'])
    const timer = `${desktopUnitBase(this.deployment)}.timer`
    if (options.start === false) {
      // --no-start：只落盘不启用。若此前已 enable/active，先 disable --now 收敛到停止态；
      // 对未启用的 timer 该命令是幂等 no-op。
      await this.dependencies.runSystemctl(['disable', '--now', timer])
    } else {
      await this.dependencies.runSystemctl(['enable', '--now', timer])
    }
    return {
      binary,
      service: desktopServiceFile(this.deployment),
      timer: desktopTimerFile(this.deployment),
      config: desktopConfigFile(this.deployment),
    }
  }

  async uninstall(): Promise<void> {
    const unit = desktopUnitBase(this.deployment)
    const timer = desktopTimerFile(this.deployment)
    if (await this.dependencies.exists(timer)) {
      await this.dependencies.runSudo(['systemctl', 'disable', '--now', `${unit}.timer`])
    }
    await this.dependencies.removeFiles([
      timer,
      desktopServiceFile(this.deployment),
      desktopConfigFile(this.deployment),
    ])
    const binaryDir = desktopBinaryDir(this.deployment)
    if (await this.dependencies.exists(binaryDir)) {
      await this.dependencies.removeDirectory(binaryDir)
    }
    await this.dependencies.runSudo(['systemctl', 'daemon-reload'])
  }
}

// ─── 桌面端安装 / 卸载（macOS） ────────────────────────────────────

export interface MacOSDesktopServiceDependencies {
  /** 复制 release 二进制为 root-owned 桌面端副本（安装期以 root 运行）。 */
  copyExecutable(source: string, destination: string): Promise<void>
  /** 确保桌面端副本可执行（macOS ad-hoc 重签，幂等）。 */
  ensureSignature(executable: string): Promise<void>
  /** root-owned 原子写文件（plist 0644 / 配置 0600）。 */
  writeRootFile(path: string, content: string, mode: number): Promise<void>
  /** 读取现有 root 文件内容；不存在返回 null（失败回滚快照用）。 */
  readRootFile(path: string): Promise<string | null>
  /** 以 root 调用 launchctl。 */
  runLaunchctl(args: string[]): Promise<void>
  /** 该 label 是否已加载到 system domain（用于容忍未加载的 bootout）。 */
  isLoaded(label: string): Promise<boolean>
  removeFiles(paths: string[]): Promise<void>
  removeDirectory(path: string): Promise<void>
  exists(path: string): Promise<boolean>
}

export interface MacOSDesktopInstallResult {
  binary: string
  plist: string
  config: string
  /** 本次 install 后是否处于已加载（bootstrap）状态。 */
  active: boolean
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * macOS 桌面端安装/卸载。install 幂等（覆盖写 + bootout/bootstrap + enable）；
 * uninstall 幂等（未加载容忍、缺失即跳过），保留数据与用户 config。
 */
export class MacOSDesktopService {
  constructor(
    private readonly deployment: string,
    private readonly dependencies: MacOSDesktopServiceDependencies,
  ) {}

  async install(
    input: {
      dataRoot: string
      home: string
      sourceExecutable: string
      config: DesktopConnectionConfig
    },
    options: { start?: boolean } = {},
  ): Promise<MacOSDesktopInstallResult> {
    const binary = desktopBinaryPath(this.deployment)
    // 先放二进制并确保签名，再写定义；否则 bootstrap 会拒绝未签名载荷。
    await this.dependencies.copyExecutable(input.sourceExecutable, binary)
    await this.dependencies.ensureSignature(binary)
    const plist = desktopLaunchDaemonPlistPath(this.deployment)
    const config = desktopConfigFile(this.deployment)
    const logsDir = macosLogsDir(this.deployment, input.home)
    const logName = desktopLogName(this.deployment)
    const label = desktopLaunchDaemonLabel(this.deployment)
    // 失败回滚快照：旧定义/配置内容 + 旧 job 是否 loaded。
    // 二进制（root-owned 桌面端副本）按设计不回滚：失败终态不变量见 rollbackInstall。
    const previousPlist = await this.dependencies.readRootFile(plist)
    const previousConfig = await this.dependencies.readRootFile(config)
    const wasLoaded = await this.dependencies.isLoaded(label)
    // 只有真正触碰过 job 状态（bootout 过）才在回滚时清理新/失败 job；写盘阶段失败时旧 job 仍 loaded，不能抖掉它。
    let loadMutated = false
    try {
      await this.dependencies.writeRootFile(
        plist,
        generateDesktopLaunchDaemonPlist({
          executablePath: binary,
          dataRoot: input.dataRoot,
          deployment: this.deployment,
          stdoutPath: join(logsDir, `${logName}.out.log`),
          stderrPath: join(logsDir, `${logName}.err.log`),
        }),
        0o644,
      )
      await this.dependencies.writeRootFile(config, serializeDesktopConfig(input.config), 0o600)
      if (options.start === false) {
        // --no-start：落盘但不 bootstrap；用持久 disable 收敛到停止态，plist 保留给 start() 拉起。
        loadMutated = true
        await this.bootoutIfLoaded()
        await this.dependencies.runLaunchctl(['disable', `system/${label}`])
        return { binary, plist, config, active: false }
      }
      // 已加载也必须 bootout：否则旧 plist 的参数/二进制不会被替换（reload）。
      loadMutated = true
      await this.bootoutIfLoaded()
      await this.dependencies.runLaunchctl(['enable', `system/${label}`])
      await this.dependencies.runLaunchctl(['bootstrap', 'system', plist])
      return { binary, plist, config, active: true }
    } catch (error) {
      return await this.rollbackInstall({
        plist,
        config,
        previousPlist,
        previousConfig,
        wasLoaded,
        loadMutated,
        error,
      })
    }
  }

  /**
   * 失败回滚（失败终态不变量）：恢复旧 plist/配置内容；旧 job 原本 loaded 且当前已不 loaded 时
   * 重新 enable+bootstrap（不等待 health，避免回滚被健康等待卡死）。回滚自身失败合并进
   * AggregateError，不静默。二进制不回滚（硬失败重跑 install 覆盖）。
   */
  private async rollbackInstall(state: {
    plist: string
    config: string
    previousPlist: string | null
    previousConfig: string | null
    wasLoaded: boolean
    loadMutated: boolean
    error: unknown
  }): Promise<never> {
    const rollbackErrors: unknown[] = []
    if (state.loadMutated) {
      try {
        await this.bootoutIfLoaded()
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
      }
    }
    try {
      await this.restoreRootFile(state.plist, state.previousPlist, 0o644)
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError)
    }
    try {
      await this.restoreRootFile(state.config, state.previousConfig, 0o600)
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError)
    }
    if (rollbackErrors.length === 0 && state.wasLoaded && state.previousPlist !== null) {
      const label = desktopLaunchDaemonLabel(this.deployment)
      try {
        // 旧 job 仍 loaded 时不能重复 bootstrap（会 already loaded）。
        if (!(await this.dependencies.isLoaded(label))) {
          await this.dependencies.runLaunchctl(['enable', `system/${label}`])
          await this.dependencies.runLaunchctl(['bootstrap', 'system', state.plist])
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [state.error, ...rollbackErrors],
        `${describeError(state.error)}; rollback failed: ${rollbackErrors.map(describeError).join('; ')}`,
      )
    }
    throw state.error
  }

  private async restoreRootFile(path: string, content: string | null, mode: number): Promise<void> {
    if (content === null) await this.dependencies.removeFiles([path])
    else await this.dependencies.writeRootFile(path, content, mode)
  }

  /**
   * `daemon start/restart` 时确保桌面端 LaunchDaemon 已加载：已加载 no-op（避免重复
   * bootstrap 报错），plist 不存在返回 false（调用方 warn）。提权由依赖的 runLaunchctl 处理。
   */
  async ensureActive(): Promise<boolean> {
    const plist = desktopLaunchDaemonPlistPath(this.deployment)
    if (!(await this.dependencies.exists(plist))) return false
    const label = desktopLaunchDaemonLabel(this.deployment)
    await this.dependencies.runLaunchctl(['enable', `system/${label}`])
    if (!(await this.dependencies.isLoaded(label))) {
      await this.dependencies.runLaunchctl(['bootstrap', 'system', plist])
    }
    return true
  }

  async uninstall(): Promise<void> {
    const label = desktopLaunchDaemonLabel(this.deployment)
    await this.bootoutIfLoaded()
    // Option A：--no-start 会持久 disable 本 label；卸载必须清掉该记录，避免残留下次安装。
    await this.dependencies.runLaunchctl(['enable', `system/${label}`])
    await this.dependencies.removeFiles([
      desktopLaunchDaemonPlistPath(this.deployment),
      desktopConfigFile(this.deployment),
    ])
    const binaryDir = desktopBinaryDir(this.deployment)
    if (await this.dependencies.exists(binaryDir)) {
      await this.dependencies.removeDirectory(binaryDir)
    }
  }

  private async bootoutIfLoaded(): Promise<void> {
    const label = desktopLaunchDaemonLabel(this.deployment)
    if (await this.dependencies.isLoaded(label)) {
      await this.dependencies.runLaunchctl([
        'bootout',
        'system',
        desktopLaunchDaemonPlistPath(this.deployment),
      ])
    }
  }
}

// ─── daemon status：桌面端状态（E1） ───────────────────────────────

export interface DesktopStatusReport {
  deployment: string
  /** oneshot 服务单元名（macOS 上是 LaunchDaemon label）。 */
  unit: string
  /** timer 单元名（macOS 上同为 label）。 */
  timer: string
  /** timer 是否 active；读取失败为 null（未知，不猜）。 */
  timerActive: boolean | null
  /** 服务是否 active；读取失败为 null。 */
  serviceActive: boolean | null
  /**
   * libexec/beecodeai-desktop-<代号>/beecodeai-desktop 的构建号（桌面端实际已装版本）；
   * 不存在/读取失败为 null。
   */
  binaryBuildId?: string | null
  /** 最近一次桌面端 run 的错误摘要；读取失败/无错误为 null。 */
  lastError: string | null
}

/** daemon 二进制自己的状态：与桌面端无关，单独从 <dataRoot>/bin/beecodeai 读。 */
export interface DaemonBinaryStatus {
  /** daemon 二进制的构建号（跑 --version 读）；不存在/读取失败为 null。 */
  installedBuildId: string | null
  /** 是否存在未提交的 .bak（daemon 升级进行中）。 */
  upgradePending: boolean
}

export interface DaemonBinaryDependencies {
  readDaemonBuildId(executable: string): string | null
  exists(path: string): boolean
}

function defaultDaemonBinaryDependencies(): DaemonBinaryDependencies {
  return {
    readDaemonBuildId: (executable) => {
      try {
        if (!existsSync(executable)) return null
        const value = execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim()
        return value === '' ? null : value
      } catch {
        return null
      }
    },
    exists: (candidate) => existsSync(candidate),
  }
}

/**
 * 读 daemon 二进制状态。桌面端报告不携带 daemon 字段：两者是不同的东西，混在一个对象里
 * 会出现 desktop.installedBuildId 装着 daemon 版本的误导，所以单独读、单独返回。
 */
export function readDaemonBinaryStatus(
  dataRoot: string,
  dependencies: DaemonBinaryDependencies = defaultDaemonBinaryDependencies(),
): DaemonBinaryStatus {
  const binaryPath = join(dataRoot, 'bin', 'beecodeai')
  return {
    installedBuildId: dependencies.readDaemonBuildId(binaryPath),
    upgradePending: dependencies.exists(daemonBinaryBackupPath(binaryPath)),
  }
}

/**
 * systemd journal（`-o cat`）里非根因的行：unit 自身的元数据行与生命周期行。
 * 桌面端应用输出（stdout/stderr）不带这些前缀，过滤后最后一条才是本次 run 的错误摘要。
 */
const SYSTEMD_JOURNAL_NOISE =
  /^(?:[^\s]+\.service: |Failed to start |Started |Starting |Stopping |Stopped |Deactivated |Finished |Succeeded )/

/**
 * 从（已过滤 systemd 噪声的）行里解析结构化错误块并取顶层 message。
 *
 * 桌面端失败会写多行结构化错误（TS 默认 TOON、Rust `tick` 为单行 JSON）。从最后一行
 * 匹配 `^code:`（TOON）或 `^{ `（JSON）开始到末尾取出错误块并解码；解析失败返回 null，
 * 由调用方回退旧行为。必须先过滤 systemd 噪声：Linux journal 会在 app stderr 之后追加
 * 生命周期行，拼进 TOON 块会导致解码失败。
 */
function extractStructuredErrorMessage(lines: readonly string[]): string | null {
  let start = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] as string
    if (/^code:/.test(line) || /^\{/.test(line)) {
      start = i
      break
    }
  }
  if (start < 0) return null
  const block = lines.slice(start).join('\n')
  try {
    const parsed = /^\{/.test(lines[start]) ? JSON.parse(block) : decodeToon(block)
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as { message?: unknown }).message === 'string'
    ) {
      return (parsed as { message: string }).message
    }
  } catch {
    return null
  }
  return null
}

/**
 * 从 systemd Result 与桌面端 journal 末尾若干行解析最近一次桌面端 run 的错误摘要。
 *
 * systemd 会在应用输出之后追加自身的生命周期行（如 `Failed to start ...`），
 * 这些不是根因；取过滤后最后一条应用输出，全被过滤时回退 `desktop run result: <Result>`。
 * `success`/空 Result 视为无错误。
 */
export function linuxDesktopLastError(result: string, journalText: string): string | null {
  if (!result || result === 'success') return null
  const lines = journalText
    .split('\n')
    .map((value) => value.trim())
    .filter((value) => value !== '')
    .filter((value) => !SYSTEMD_JOURNAL_NOISE.test(value))
  return extractStructuredErrorMessage(lines) ?? lines.at(-1) ?? `desktop run result: ${result}`
}

export interface DesktopStatusDependencies {
  isSystemdUnitActive(unit: string): boolean | null
  readDesktopBuildId(executable: string): string | null
  readLastError(unit: string): string | null
  exists(path: string): boolean
}

function defaultHostStatusDependencies(): DesktopStatusDependencies {
  return {
    isSystemdUnitActive: (unit) => {
      try {
        return (
          execFileSync('systemctl', ['is-active', unit], { encoding: 'utf8' }).trim() === 'active'
        )
      } catch {
        return null
      }
    },
    readDesktopBuildId: (executable) => {
      try {
        if (!existsSync(executable)) return null
        const value = execFileSync(executable, ['version'], { encoding: 'utf8' }).trim()
        return value === '' ? null : value
      } catch {
        return null
      }
    },
    readLastError: (unit) => {
      try {
        const result = execFileSync('systemctl', ['show', '-p', 'Result', '--value', unit], {
          encoding: 'utf8',
        }).trim()
        if (!result || result === 'success') return null
        const journalText = execFileSync(
          'journalctl',
          ['-u', unit, '-n', '20', '--no-pager', '-o', 'cat'],
          { encoding: 'utf8' },
        )
        return linuxDesktopLastError(result, journalText)
      } catch {
        return null
      }
    },
    exists: (candidate) => existsSync(candidate),
  }
}

/** 读取本部署桌面端的运维状态（供 daemon status）；读取失败一律降级为 null/未知，不抛错。 */
export function readDesktopStatus(
  deployment: string,
  dependencies: DesktopStatusDependencies = defaultHostStatusDependencies(),
): DesktopStatusReport {
  const unitBase = desktopUnitBase(deployment)
  return {
    deployment,
    unit: `${unitBase}.service`,
    timer: `${unitBase}.timer`,
    timerActive: dependencies.isSystemdUnitActive(`${unitBase}.timer`),
    serviceActive: dependencies.isSystemdUnitActive(`${unitBase}.service`),
    binaryBuildId: dependencies.readDesktopBuildId(desktopBinaryPath(deployment)),
    lastError: dependencies.readLastError(`${unitBase}.service`),
  }
}

// ─── daemon status：桌面端状态（macOS） ────────────────────────────

export interface MacOSDesktopStatusDependencies {
  /** 该 label 是否已加载到 system domain；读取失败为 null（未知，不猜）。 */
  isLaunchdJobLoaded(label: string): boolean | null
  readDesktopBuildId(executable: string): string | null
  /** 最近一次桌面端 run 的错误摘要：launchd 末次退出码 + 桌面端 stderr；成功归零。 */
  readLastError(label: string, logsDir: string): string | null
  exists(path: string): boolean
}

/**
 * 从 `launchctl print` 输出与桌面端 stderr 解析最近一次桌面端 run 的错误摘要。
 *
 * 语义与 Linux `systemctl show -p Result` 对齐（真机读数：launchctl print 失败时输出
 * `last exit code = <n>`，运行中/从未退出为 `(never exited)`）：
 * - `last exit code = 0` 或 `(never exited)` → 无错误（成功归零）；
 * - 非 0 → 取桌面端 stderr 最后一条非空行（桌面端进程写 StandardErrorPath），
 *   stderr 不可用则回退 `desktop run exited with code N`；
 * - 解析不到退出码 → 未知（null），不猜。
 */
export function macosDesktopLastError(
  printOutput: string,
  stderrText: string | null,
): string | null {
  const match = /last exit code = (-?\d+)/.exec(printOutput)
  if (!match) return null
  const code = Number(match[1])
  if (code === 0) return null
  const lines = (stderrText ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return (
    extractStructuredErrorMessage(lines) ?? lines.at(-1) ?? `desktop run exited with code ${code}`
  )
}

function defaultMacOSHostStatusDependencies(deployment: string): MacOSDesktopStatusDependencies {
  return {
    isLaunchdJobLoaded: (label) => {
      try {
        execFileSync('launchctl', ['print', `system/${label}`], { stdio: 'ignore' })
        return true
      } catch {
        return null
      }
    },
    readDesktopBuildId: (executable) => {
      try {
        if (!existsSync(executable)) return null
        const value = execFileSync(executable, ['version'], { encoding: 'utf8' }).trim()
        return value === '' ? null : value
      } catch {
        return null
      }
    },
    readLastError: (label, logsDir) => {
      try {
        const printed = execFileSync('launchctl', ['print', `system/${label}`], {
          encoding: 'utf8',
        })
        const stderrPath = join(logsDir, `${desktopLogName(deployment)}.err.log`)
        const stderrText = existsSync(stderrPath) ? readFileSync(stderrPath, 'utf8') : null
        return macosDesktopLastError(printed, stderrText)
      } catch {
        return null
      }
    },
    exists: (candidate) => existsSync(candidate),
  }
}

/**
 * 读取本部署桌面端的运维状态（macOS LaunchDaemon）；读取失败一律降级为 null/未知，不抛错。
 * `unit`/`timer` 复用 DesktopStatusReport 字段承载 label（macOS 没有独立 timer 单元）。
 */
export function readMacOSDesktopStatus(
  deployment: string,
  dataRoot: string,
  dependencies?: MacOSDesktopStatusDependencies,
): DesktopStatusReport {
  const deps = dependencies ?? defaultMacOSHostStatusDependencies(deployment)
  const label = desktopLaunchDaemonLabel(deployment)
  return {
    deployment,
    unit: label,
    timer: label,
    timerActive: deps.isLaunchdJobLoaded(label),
    serviceActive: null,
    binaryBuildId: deps.readDesktopBuildId(desktopBinaryPath(deployment)),
    lastError: deps.readLastError(label, join(dataRoot, 'logs')),
  }
}
