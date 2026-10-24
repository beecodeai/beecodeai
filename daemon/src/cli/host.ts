/**
 * host — daemon 升级代理的 CLI 侧能力（安装 / 服务定义 / 状态）
 *
 * TS host 运行时已迁到 Rust：`beecodeai-desktop --daemon-host
 * --data-root <dataRoot>`，由 systemd timer / launchd 每 10s 拉起。本模块只保留 CLI 侧职责：
 * - host 服务定义生成（systemd unit/timer、launchd plist）与 root-owned 连接事实副本
 * - `daemon inspect` 的服务定义组装（复用 daemon 服务定义生成器）
 * - host 安装/卸载（Linux systemd / macOS launchd）
 * - host 运维状态读取（`daemon status`）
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
  resolveWindowsHostExecutable,
  type WindowsTaskDefinition,
  windowsTaskDefinition,
  windowsTaskName,
} from './daemon-service-windows'
import { buildLaunchDaemonEnvironment, generateLaunchDaemonPlist } from './launch-daemon'
import { operationFailed } from './runtime'

const HOST_BINARY_ROOT = '/usr/local/libexec'
const HOST_CONFIG_DIR = '/etc/beecodeai'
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

export interface HostPaths {
  dataRoot: string
  deployment: string
  /** 用户态连接配置：<dataRoot>/daemon-config.json（含 secret，owner=安装用户）。 */
  userConfigPath: string
  /** 本部署 daemon 二进制：<dataRoot>/bin/beecodeai。 */
  daemonBinaryPath: string
}

/** 由 `--data-root` 派生 host 所需路径与部署代号（`daemon inspect` 仍使用）。 */
export function resolveHostPaths(dataRoot: string): HostPaths {
  const resolved = resolve(dataRoot)
  const deployment = deploymentFromDataRoot(resolved)
  return {
    dataRoot: resolved,
    deployment,
    userConfigPath: join(resolved, 'daemon-config.json'),
    daemonBinaryPath: join(resolved, 'bin', 'beecodeai'),
  }
}

// ─── host 制品路径（Linux） ───────────────────────────────────────

/** host systemd 单元名前缀：beecodeai-host[-<代号>]。 */
export function hostUnitBase(deployment: string): string {
  // 复用 daemon 的部署后缀口径：一律 -<代号>。
  return `beecodeai-host${getEnvSuffixFor(deployment)}`
}

export function hostBinaryDir(deployment: string): string {
  return join(HOST_BINARY_ROOT, hostUnitBase(deployment))
}

export function hostBinaryPath(deployment: string): string {
  return join(hostBinaryDir(deployment), 'beecodeai')
}

export function hostServiceFile(deployment: string): string {
  return join(SYSTEMD_UNIT_DIR, `${hostUnitBase(deployment)}.service`)
}

export function hostTimerFile(deployment: string): string {
  return join(SYSTEMD_UNIT_DIR, `${hostUnitBase(deployment)}.timer`)
}

export function hostConfigFile(deployment: string): string {
  return join(HOST_CONFIG_DIR, `${hostUnitBase(deployment)}.json`)
}

/** 已装 daemon 二进制的升级备份路径：<binary>.bak。 */
function daemonBinaryBackupPath(binaryPath: string): string {
  return `${binaryPath}.bak`
}

// ─── host 制品路径（macOS） ───────────────────────────────────────

/** host LaunchDaemon label：com.beecodeai.host.<代号>。 */
export function hostLaunchDaemonLabel(deployment: string): string {
  return `com.beecodeai.host.${deployment}`
}

/** host system plist 路径：/Library/LaunchDaemons/com.beecodeai.host.<代号>.plist。 */
export function hostLaunchDaemonPlistPath(deployment: string): string {
  return join(MACOS_LAUNCH_DAEMON_DIR, `${hostLaunchDaemonLabel(deployment)}.plist`)
}

/** host 日志文件名前缀：beecodeai-host[-<代号>]。 */
export function hostLogName(deployment: string): string {
  return hostUnitBase(deployment)
}

// ─── host 服务定义 ────────────────────────────────────────────────

/**
 * host 服务定义：oneshot、root、跑一次 `beecodeai --daemon-host --data-root`。
 *
 * Rust host 用 `--daemon-host` 进入 daemon 模式；WorkingDirectory 固定到 data-root，
 * 避免 oneshot 继承 systemd 的默认 cwd。
 */
export function generateHostServiceFile(options: {
  executablePath: string
  dataRoot: string
  deployment: string
}): string {
  const execStart = [options.executablePath, '--daemon-host', '--data-root', options.dataRoot]
    .map(quoteSystemdWord)
    .join(' ')
  return `[Unit]
Description=BeeCodeAI Host (${options.deployment})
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

/** host timer 定义：开机 10s 后启动，之后每 10s 触发一次。 */
export function generateHostTimerFile(deployment: string): string {
  const unit = hostUnitBase(deployment)
  return `[Unit]
Description=BeeCodeAI Host Timer (${deployment})

[Timer]
OnBootSec=10s
OnUnitActiveSec=10s
AccuracySec=1s
Unit=${unit}.service

[Install]
WantedBy=timers.target
`
}

/**
 * host LaunchDaemon 定义（macOS）：以 root 运行、RunAtLoad + StartInterval=10、
 * 不设 KeepAlive（oneshot 跑完即退，由 StartInterval 周期拉起）。
 */
export function generateHostLaunchDaemonPlist(options: {
  executablePath: string
  dataRoot: string
  deployment: string
  stdoutPath: string
  stderrPath: string
}): string {
  return generateLaunchDaemonPlist({
    label: hostLaunchDaemonLabel(options.deployment),
    cwd: options.dataRoot,
    home: '/',
    executablePath: options.executablePath,
    programArguments: ['--daemon-host', '--data-root', options.dataRoot],
    keepAlive: false,
    startInterval: 10,
    stdoutPath: options.stdoutPath,
    stderrPath: options.stderrPath,
    environment: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    },
  })
}

// ─── root-owned 连接事实副本 ──────────────────────────────────────

export interface HostConnectionConfig {
  serverUrl: string
  computerId: number
  computerToken: string
  deployment: string
  dataRoot: string
}

/** 序列化 root-owned 连接事实副本（供 host 配置自愈；含 token，必须 0600）。 */
export function serializeHostConfig(config: HostConnectionConfig): string {
  return `${JSON.stringify(config)}\n`
}

// ─── daemon inspect：服务定义组装 ─────────────────────────────────

export type ServiceKind = 'systemd' | 'launchd' | 'windows'

export interface ServiceInspection {
  kind: ServiceKind
  name: string
  path: string
  content: string
  /** Windows 结构化 Task 定义（可选）；host 用它判断是否按需重注册。 */
  definition?: WindowsTaskDefinition
}

export interface InspectAccount {
  user: string
  group: string
  home: string
  shell: string
}

/**
 * 组装本部署 daemon 服务定义（供 host 在升级时比对/reload）。
 *
 * content 直接复用平台服务定义生成器；inspect 不解析既有定义文件，
 * 也不从既有定义回读字段（显式 --port 等安装期参数不在 inspect 合同内）。
 */
export function buildServiceInspection(options: {
  platform: NodeJS.Platform
  deployment: string
  dataRoot: string
  installRoot?: string
  hostExecutable?: string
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
      hostExecutablePath: resolveWindowsHostExecutable({
        explicit: options.hostExecutable,
        envValue: process.env.BEECODEAI_HOST_BINARY,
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

// ─── host 安装 / 卸载（Linux） ────────────────────────────────────

export interface LinuxHostServiceDependencies {
  /** 复制 release 二进制为 root-owned host 副本（安装期以 root 运行）。 */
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

export interface LinuxHostInstallResult {
  binary: string
  service: string
  timer: string
  config: string
}

/** Linux host 安装/卸载。install 幂等（覆盖写 + enable --now），uninstall 幂等（缺失即跳过）。 */
export class LinuxHostService {
  constructor(
    private readonly deployment: string,
    private readonly dependencies: LinuxHostServiceDependencies,
  ) {}

  async install(
    input: {
      dataRoot: string
      sourceExecutable: string
      config: HostConnectionConfig
    },
    options: { start?: boolean } = {},
  ): Promise<LinuxHostInstallResult> {
    const binary = hostBinaryPath(this.deployment)
    await this.dependencies.copyExecutable(input.sourceExecutable, binary)
    await this.dependencies.writeRootFile(
      hostServiceFile(this.deployment),
      generateHostServiceFile({
        executablePath: binary,
        dataRoot: input.dataRoot,
        deployment: this.deployment,
      }),
      0o644,
    )
    await this.dependencies.writeRootFile(
      hostTimerFile(this.deployment),
      generateHostTimerFile(this.deployment),
      0o644,
    )
    await this.dependencies.writeRootFile(
      hostConfigFile(this.deployment),
      serializeHostConfig(input.config),
      0o600,
    )
    await this.dependencies.runSystemctl(['daemon-reload'])
    const timer = `${hostUnitBase(this.deployment)}.timer`
    if (options.start === false) {
      // --no-start：只落盘不启用。若此前已 enable/active，先 disable --now 收敛到停止态；
      // 对未启用的 timer 该命令是幂等 no-op。
      await this.dependencies.runSystemctl(['disable', '--now', timer])
    } else {
      await this.dependencies.runSystemctl(['enable', '--now', timer])
    }
    return {
      binary,
      service: hostServiceFile(this.deployment),
      timer: hostTimerFile(this.deployment),
      config: hostConfigFile(this.deployment),
    }
  }

  async uninstall(): Promise<void> {
    const unit = hostUnitBase(this.deployment)
    const timer = hostTimerFile(this.deployment)
    if (await this.dependencies.exists(timer)) {
      await this.dependencies.runSudo(['systemctl', 'disable', '--now', `${unit}.timer`])
    }
    await this.dependencies.removeFiles([
      timer,
      hostServiceFile(this.deployment),
      hostConfigFile(this.deployment),
    ])
    const binaryDir = hostBinaryDir(this.deployment)
    if (await this.dependencies.exists(binaryDir)) {
      await this.dependencies.removeDirectory(binaryDir)
    }
    await this.dependencies.runSudo(['systemctl', 'daemon-reload'])
  }
}

// ─── host 安装 / 卸载（macOS） ────────────────────────────────────

export interface MacOSHostServiceDependencies {
  /** 复制 release 二进制为 root-owned host 副本（安装期以 root 运行）。 */
  copyExecutable(source: string, destination: string): Promise<void>
  /** 确保 host 副本可执行（macOS ad-hoc 重签，幂等）。 */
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

export interface MacOSHostInstallResult {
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
 * macOS host 安装/卸载。install 幂等（覆盖写 + bootout/bootstrap + enable）；
 * uninstall 幂等（未加载容忍、缺失即跳过），保留数据与用户 config。
 */
export class MacOSHostService {
  constructor(
    private readonly deployment: string,
    private readonly dependencies: MacOSHostServiceDependencies,
  ) {}

  async install(
    input: {
      dataRoot: string
      home: string
      sourceExecutable: string
      config: HostConnectionConfig
    },
    options: { start?: boolean } = {},
  ): Promise<MacOSHostInstallResult> {
    const binary = hostBinaryPath(this.deployment)
    // 先放二进制并确保签名，再写定义；否则 bootstrap 会拒绝未签名载荷。
    await this.dependencies.copyExecutable(input.sourceExecutable, binary)
    await this.dependencies.ensureSignature(binary)
    const plist = hostLaunchDaemonPlistPath(this.deployment)
    const config = hostConfigFile(this.deployment)
    const logsDir = macosLogsDir(this.deployment, input.home)
    const logName = hostLogName(this.deployment)
    const label = hostLaunchDaemonLabel(this.deployment)
    // 失败回滚快照：旧定义/配置内容 + 旧 job 是否 loaded。
    // 二进制（root-owned host 副本）按设计不回滚：失败终态不变量见 rollbackInstall。
    const previousPlist = await this.dependencies.readRootFile(plist)
    const previousConfig = await this.dependencies.readRootFile(config)
    const wasLoaded = await this.dependencies.isLoaded(label)
    // 只有真正触碰过 job 状态（bootout 过）才在回滚时清理新/失败 job；写盘阶段失败时旧 job 仍 loaded，不能抖掉它。
    let loadMutated = false
    try {
      await this.dependencies.writeRootFile(
        plist,
        generateHostLaunchDaemonPlist({
          executablePath: binary,
          dataRoot: input.dataRoot,
          deployment: this.deployment,
          stdoutPath: join(logsDir, `${logName}.out.log`),
          stderrPath: join(logsDir, `${logName}.err.log`),
        }),
        0o644,
      )
      await this.dependencies.writeRootFile(config, serializeHostConfig(input.config), 0o600)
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
      const label = hostLaunchDaemonLabel(this.deployment)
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
   * `daemon start/restart` 时确保 host LaunchDaemon 已加载：已加载 no-op（避免重复
   * bootstrap 报错），plist 不存在返回 false（调用方 warn）。提权由依赖的 runLaunchctl 处理。
   */
  async ensureActive(): Promise<boolean> {
    const plist = hostLaunchDaemonPlistPath(this.deployment)
    if (!(await this.dependencies.exists(plist))) return false
    const label = hostLaunchDaemonLabel(this.deployment)
    await this.dependencies.runLaunchctl(['enable', `system/${label}`])
    if (!(await this.dependencies.isLoaded(label))) {
      await this.dependencies.runLaunchctl(['bootstrap', 'system', plist])
    }
    return true
  }

  async uninstall(): Promise<void> {
    const label = hostLaunchDaemonLabel(this.deployment)
    await this.bootoutIfLoaded()
    // Option A：--no-start 会持久 disable 本 label；卸载必须清掉该记录，避免残留下次安装。
    await this.dependencies.runLaunchctl(['enable', `system/${label}`])
    await this.dependencies.removeFiles([
      hostLaunchDaemonPlistPath(this.deployment),
      hostConfigFile(this.deployment),
    ])
    const binaryDir = hostBinaryDir(this.deployment)
    if (await this.dependencies.exists(binaryDir)) {
      await this.dependencies.removeDirectory(binaryDir)
    }
  }

  private async bootoutIfLoaded(): Promise<void> {
    const label = hostLaunchDaemonLabel(this.deployment)
    if (await this.dependencies.isLoaded(label)) {
      await this.dependencies.runLaunchctl([
        'bootout',
        'system',
        hostLaunchDaemonPlistPath(this.deployment),
      ])
    }
  }
}

// ─── daemon status：host 状态（E1） ───────────────────────────────

export interface HostStatusReport {
  deployment: string
  /** host oneshot 服务单元名。 */
  unit: string
  /** host timer 单元名。 */
  timer: string
  /** timer 是否 active；读取失败为 null（未知，不猜）。 */
  timerActive: boolean | null
  /** host 服务是否 active；读取失败为 null。 */
  serviceActive: boolean | null
  /** dataRoot/bin/beecodeai 的构建号（deprecated：daemon 二进制版本，不代表 host）。 */
  installedBuildId: string | null
  /**
   * libexec/beecodeai-host-<代号>/beecodeai 的构建号（host 实际已装版本，Linux/macOS）；
   * 不存在/读取失败为 null。
   */
  binaryBuildId?: string | null
  /** 最近一次 host run 的错误摘要；读取失败/无错误为 null。 */
  lastError: string | null
  /** 是否存在未提交的 .bak（升级进行中）。 */
  upgradePending: boolean
}

/**
 * systemd journal（`-o cat`）里非根因的行：unit 自身的元数据行与生命周期行。
 * host 应用输出（stdout/stderr）不带这些前缀，过滤后最后一条才是本次 run 的错误摘要。
 */
const SYSTEMD_JOURNAL_NOISE =
  /^(?:[^\s]+\.service: |Failed to start |Started |Starting |Stopping |Stopped |Deactivated |Finished |Succeeded )/

/**
 * 从（已过滤 systemd 噪声的）行里解析结构化错误块并取顶层 message。
 *
 * host 失败会写多行结构化错误（TS 默认 TOON、Rust `--daemon-host` 为单行 JSON）。从最后一行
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
 * 从 systemd Result 与 host journal 末尾若干行解析最近一次 host run 的错误摘要。
 *
 * systemd 会在应用输出之后追加自身的生命周期行（如 `Failed to start ...`），
 * 这些不是根因；取过滤后最后一条应用输出，全被过滤时回退 `host run result: <Result>`。
 * `success`/空 Result 视为无错误。
 */
export function linuxHostLastError(result: string, journalText: string): string | null {
  if (!result || result === 'success') return null
  const lines = journalText
    .split('\n')
    .map((value) => value.trim())
    .filter((value) => value !== '')
    .filter((value) => !SYSTEMD_JOURNAL_NOISE.test(value))
  return extractStructuredErrorMessage(lines) ?? lines.at(-1) ?? `host run result: ${result}`
}

export interface HostStatusDependencies {
  isSystemdUnitActive(unit: string): boolean | null
  readBuildId(executable: string): string | null
  readLastError(unit: string): string | null
  exists(path: string): boolean
}

function defaultHostStatusDependencies(): HostStatusDependencies {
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
    readBuildId: (executable) => {
      try {
        if (!existsSync(executable)) return null
        const value = execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim()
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
        return linuxHostLastError(result, journalText)
      } catch {
        return null
      }
    },
    exists: (candidate) => existsSync(candidate),
  }
}

/** 读取本部署 host 的运维状态（供 daemon status）；读取失败一律降级为 null/未知，不抛错。 */
export function readHostStatus(
  deployment: string,
  dataRoot: string,
  dependencies: HostStatusDependencies = defaultHostStatusDependencies(),
): HostStatusReport {
  const unitBase = hostUnitBase(deployment)
  const binaryPath = join(dataRoot, 'bin', 'beecodeai')
  return {
    deployment,
    unit: `${unitBase}.service`,
    timer: `${unitBase}.timer`,
    timerActive: dependencies.isSystemdUnitActive(`${unitBase}.timer`),
    serviceActive: dependencies.isSystemdUnitActive(`${unitBase}.service`),
    installedBuildId: dependencies.readBuildId(binaryPath),
    binaryBuildId: dependencies.readBuildId(hostBinaryPath(deployment)),
    lastError: dependencies.readLastError(`${unitBase}.service`),
    upgradePending: dependencies.exists(daemonBinaryBackupPath(binaryPath)),
  }
}

// ─── daemon status：host 状态（macOS） ────────────────────────────

export interface MacOSHostStatusDependencies {
  /** 该 label 是否已加载到 system domain；读取失败为 null（未知，不猜）。 */
  isLaunchdJobLoaded(label: string): boolean | null
  readBuildId(executable: string): string | null
  /** 最近一次 host run 的错误摘要：launchd 末次退出码 + host stderr；成功归零。 */
  readLastError(label: string, logsDir: string): string | null
  exists(path: string): boolean
}

/**
 * 从 `launchctl print` 输出与 host stderr 解析最近一次 host run 的错误摘要。
 *
 * 语义与 Linux `systemctl show -p Result` 对齐（真机读数：launchctl print 失败时输出
 * `last exit code = <n>`，运行中/从未退出为 `(never exited)`）：
 * - `last exit code = 0` 或 `(never exited)` → 无错误（成功归零）；
 * - 非 0 → 取 host stderr 最后一条非空行（host 进程写 StandardErrorPath），
 *   stderr 不可用则回退 `host run exited with code N`；
 * - 解析不到退出码 → 未知（null），不猜。
 */
export function macosHostLastError(printOutput: string, stderrText: string | null): string | null {
  const match = /last exit code = (-?\d+)/.exec(printOutput)
  if (!match) return null
  const code = Number(match[1])
  if (code === 0) return null
  const lines = (stderrText ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return extractStructuredErrorMessage(lines) ?? lines.at(-1) ?? `host run exited with code ${code}`
}

function defaultMacOSHostStatusDependencies(deployment: string): MacOSHostStatusDependencies {
  return {
    isLaunchdJobLoaded: (label) => {
      try {
        execFileSync('launchctl', ['print', `system/${label}`], { stdio: 'ignore' })
        return true
      } catch {
        return null
      }
    },
    readBuildId: (executable) => {
      try {
        if (!existsSync(executable)) return null
        const value = execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim()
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
        const stderrPath = join(logsDir, `${hostLogName(deployment)}.err.log`)
        const stderrText = existsSync(stderrPath) ? readFileSync(stderrPath, 'utf8') : null
        return macosHostLastError(printed, stderrText)
      } catch {
        return null
      }
    },
    exists: (candidate) => existsSync(candidate),
  }
}

/**
 * 读取本部署 host 的运维状态（macOS LaunchDaemon）；读取失败一律降级为 null/未知，不抛错。
 * `unit`/`timer` 复用 HostStatusReport 字段承载 label（macOS 没有独立 timer 单元）。
 */
export function readMacOSHostStatus(
  deployment: string,
  dataRoot: string,
  dependencies?: MacOSHostStatusDependencies,
): HostStatusReport {
  const deps = dependencies ?? defaultMacOSHostStatusDependencies(deployment)
  const label = hostLaunchDaemonLabel(deployment)
  const binaryPath = join(dataRoot, 'bin', 'beecodeai')
  return {
    deployment,
    unit: label,
    timer: label,
    timerActive: deps.isLaunchdJobLoaded(label),
    serviceActive: null,
    installedBuildId: deps.readBuildId(binaryPath),
    binaryBuildId: deps.readBuildId(hostBinaryPath(deployment)),
    lastError: deps.readLastError(label, join(dataRoot, 'logs')),
    upgradePending: deps.exists(daemonBinaryBackupPath(binaryPath)),
  }
}
