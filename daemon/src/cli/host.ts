/**
 * host — daemon 升级代理的 CLI 能力
 *
 * host 是该部署 daemon 二进制的一份 root-owned 副本，由 systemd timer 每 10s
 * 调用 `beecodeai daemon host --data-root <dataRoot>` 跑一次并退出。本模块提供：
 * - data-root 派生（config / 二进制 / 部署代号）
 * - host 服务定义与 root-owned 连接事实副本的生成
 * - `daemon inspect` 的服务定义组装（复用 daemon 服务定义生成器）
 * - host 安装/卸载（Linux）
 * - 一次 run：读连接事实 → 取健康 installedBuildId → hostSync 上报/领取目标
 *   （只记录目标，替换二进制由 T6 接）
 *
 * host 不读任何 BEECODEAI_* 环境变量：部署代号只从 data-root 目录名推导。
 */

import { execFile, execFileSync } from 'node:child_process'
import { chownSync, existsSync, lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { decode as decodeToon } from '@toon-format/toon'
import {
  parseComputerConfig,
  parseComputerConfigText,
  writeComputerConfigAtomic as writeCanonicalComputerConfig,
} from '../../install-support/config-contract.mjs'
import { buildId } from '../build-id'
import { readOptionalComputerConfig } from '../computer/config'
import { getEnvSuffixFor, linuxServiceName, macosServiceLabel } from '../env-config'
import { escapeSystemdPath, generateServiceFile, quoteSystemdWord } from './daemon-service-linux'
import {
  macosLogName,
  macosLogsDir,
  macosPlistPath,
  readMacOSAccount,
  resolveMacOSAccountByUid,
} from './daemon-service-macos'
import {
  generateWindowsTaskXml,
  type WindowsTaskDefinition,
  windowsTaskDefinition,
  windowsTaskName,
} from './daemon-service-windows'
import {
  type HostSyncInstallPlan,
  type HostSyncOutcome,
  postHostSync,
  probeInstalledBuildId,
} from './host-sync'
import {
  createHostUpgrader,
  daemonBinaryBackupPath,
  downloadToFile,
  extractDaemonBinary,
  type HostRecoveryOutcome,
  type HostUpgradeAccount,
  type HostUpgradeDependencies,
  HostUpgradeError,
  type HostUpgradeOutcome,
  type HostUpgradeRunner,
} from './host-upgrade'
import {
  buildLaunchDaemonEnvironment,
  ensureMacOSCodeSignature,
  generateLaunchDaemonPlist,
} from './launch-daemon'
import { operationFailed } from './runtime'

/** 部署数据根目录名前缀：`~/.beecodeai-<代号>`。 */
const DATA_ROOT_PREFIX = '.beecodeai'
const DEPLOYMENT_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/

const HOST_BINARY_ROOT = '/usr/local/libexec'
/** host 调 root-tick 的唯一硬超时：到点 SIGKILL，然后继续 hostSync。 */
const ROOT_TICK_TIMEOUT_MS = 30_000
const HOST_CONFIG_DIR = '/etc/beecodeai'
const SYSTEMD_UNIT_DIR = '/etc/systemd/system'
const MACOS_LAUNCH_DAEMON_DIR = '/Library/LaunchDaemons'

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

/** 由 `--data-root` 派生 host 运行所需的全部路径与部署代号。 */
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
    cwd: '/',
    home: '/',
    executablePath: options.executablePath,
    programArguments: ['daemon', 'host', '--data-root', options.dataRoot],
    keepAlive: false,
    startInterval: 10,
    stdoutPath: options.stdoutPath,
    stderrPath: options.stderrPath,
    environment: {
      BUN_FEATURE_FLAG_NO_ORPHANS: '1',
      PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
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

/** 解析并校验 host 连接事实副本。 */
export function parseHostConfig(text: string): HostConnectionConfig {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw operationFailed(
      `invalid host config JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw operationFailed('host config must be an object')
  }
  const record = value as Record<string, unknown>
  const { serverUrl, computerId, computerToken, deployment, dataRoot } = record
  const base = parseComputerConfig({ serverUrl, computerId, computerToken })
  if (typeof deployment !== 'string' || deployment.length === 0) {
    throw operationFailed('host config deployment must be a non-empty string')
  }
  if (typeof dataRoot !== 'string' || !isAbsolute(dataRoot)) {
    throw operationFailed('host config dataRoot must be an absolute path')
  }
  return { ...base, deployment, dataRoot }
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}

/** 读取指定路径的连接事实副本；缺失/损坏时抛错（不做静默回退）。 */
export function readHostConfigAt(path: string): HostConnectionConfig {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (isEnoent(error)) {
      const missing = new Error(`host connection config is missing: ${path}`) as Error & {
        code?: string
      }
      missing.code = 'ENOENT'
      throw missing
    }
    throw error
  }
  return parseHostConfig(text)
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
  account?: InspectAccount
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
      hostExecutablePath: join(root, 'beecodeai-desktop.exe'),
      workingDirectory: root,
      logPath: join(root, 'logs', 'daemon.log'),
      taskName: windowsTaskName(deployment),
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

  async install(input: {
    dataRoot: string
    home: string
    sourceExecutable: string
    config: HostConnectionConfig
  }): Promise<MacOSHostInstallResult> {
    const binary = hostBinaryPath(this.deployment)
    // 先放二进制并确保签名，再写定义；否则 bootstrap 会拒绝未签名载荷。
    await this.dependencies.copyExecutable(input.sourceExecutable, binary)
    await this.dependencies.ensureSignature(binary)
    const plist = hostLaunchDaemonPlistPath(this.deployment)
    const logsDir = macosLogsDir(this.deployment, input.home)
    const logName = hostLogName(this.deployment)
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
    await this.dependencies.writeRootFile(
      hostConfigFile(this.deployment),
      serializeHostConfig(input.config),
      0o600,
    )
    await this.bootoutIfLoaded()
    await this.dependencies.runLaunchctl(['bootstrap', 'system', plist])
    await this.dependencies.runLaunchctl([
      'enable',
      `system/${hostLaunchDaemonLabel(this.deployment)}`,
    ])
    return { binary, plist, config: hostConfigFile(this.deployment) }
  }

  async uninstall(): Promise<void> {
    await this.bootoutIfLoaded()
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

// ─── host 连接事实与一次 run ─────────────────────────────────────

export interface ResolvedHostConnection extends HostConnectionConfig {
  /** 实际读取连接事实的文件路径。 */
  configPath: string
  /** root-owned 副本优先；缺失才回退用户配置。 */
  source: 'root' | 'user'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 读取连接事实（§4.7 步骤 1）：主源是 root-owned 副本；缺失才回退用户
 * `<dataRoot>/daemon-config.json`。root 副本存在但损坏、或与本次 data-root 不符时
 * 明确失败，不静默改用可能指向别的部署的用户配置。
 */
export function resolveHostConnection(paths: HostPaths): ResolvedHostConnection {
  const rootPath = hostConfigFile(paths.deployment)
  try {
    const config = readHostConfigAt(rootPath)
    if (config.deployment !== paths.deployment || resolve(config.dataRoot) !== paths.dataRoot) {
      throw operationFailed(`host connection config does not match data root: ${rootPath}`)
    }
    return { ...config, configPath: rootPath, source: 'root' }
  } catch (error) {
    if (!isEnoent(error)) throw error
  }

  let text: string
  try {
    text = readFileSync(paths.userConfigPath, 'utf8')
  } catch (error) {
    throw operationFailed(
      `host connection config unavailable: ${rootPath} (missing) and ${paths.userConfigPath} (${messageOf(error)})`,
    )
  }
  let base: ReturnType<typeof parseComputerConfig>
  try {
    base = parseComputerConfigText(text)
  } catch (error) {
    throw operationFailed(
      `host user config is invalid: ${paths.userConfigPath}: ${messageOf(error)}`,
    )
  }
  return {
    ...base,
    deployment: paths.deployment,
    dataRoot: paths.dataRoot,
    configPath: paths.userConfigPath,
    source: 'user',
  }
}

export interface HostRunDependencies {
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** 目标机平台；默认 process.platform（测试注入用）。 */
  platform?: NodeJS.Platform
  /** 升级执行器；默认在 Linux/macOS 上按真实依赖构造（测试注入用）。 */
  upgrade?: HostUpgradeRunner
  /** root-tick 调用；默认以 30s 硬超时执行 <dataRoot>/bin/beecodeai daemon root-tick（测试注入用）。 */
  rootTick?: (dataRoot: string) => Promise<void>
}

export interface HostRunReport {
  ok: boolean
  deployment: string
  dataRoot: string
  /** host 二进制自身构建号；仅作诊断，不代表已装版本。 */
  buildId: string
  configPath: string | null
  configSource: 'root' | 'user' | null
  /** 本次 run 是否回写了用户 daemon-config.json（config 自愈）。 */
  configHealed: boolean
  serverUrl: string | null
  computerId: number | null
  installedBuildId: string | null
  installedReason: string
  action: 'none' | 'install' | 'error'
  target: HostSyncInstallPlan | null
  attempts: number
  error: { code: string; message: string } | null
  /** 启动自愈结果（存在未提交 .bak 时）。 */
  recovery: HostRecoveryOutcome | null
  /** 本次升级结果（action=install 且平台支持时）。 */
  upgrade: HostUpgradeOutcome | null
  log: string[]
}

function emptyHostRunReport(paths: HostPaths): HostRunReport {
  return {
    ok: false,
    deployment: paths.deployment,
    dataRoot: paths.dataRoot,
    buildId: buildId ?? '',
    configPath: null,
    configSource: null,
    configHealed: false,
    serverUrl: null,
    computerId: null,
    installedBuildId: null,
    installedReason: 'not probed',
    action: 'error',
    target: null,
    attempts: 0,
    error: null,
    recovery: null,
    upgrade: null,
    log: [],
  }
}

/** 由 data-root owner 解析升级引擎所需的安装账号（Linux=getent；macOS=id/dscl）。 */
export function resolveHostUpgradeAccount(
  paths: HostPaths,
  platform: NodeJS.Platform = 'linux',
): HostUpgradeAccount {
  const metadata = lstatSync(paths.dataRoot)
  if (!metadata.isDirectory()) {
    throw operationFailed(`daemon data root is not a directory: ${paths.dataRoot}`)
  }
  if (platform === 'darwin') {
    const account = resolveMacOSAccountByUid(
      metadata.uid,
      (uid) => execFileSync('id', ['-nu', String(uid)], { encoding: 'utf8' }),
      readMacOSAccount,
    )
    return { user: account.user, uid: account.uid, gid: account.gid, home: account.home }
  }
  const account = resolveLinuxAccountByUid(metadata.uid)
  return { user: account.user, uid: metadata.uid, gid: metadata.gid, home: account.home }
}

export interface HostConfigHealResult {
  healed: boolean
  reason: string
}

/**
 * 用户 config 自愈（§4.7 步骤 1）：root 副本有效、而用户 daemon-config.json
 * 缺失/损坏时，用 root 副本原子重写（owner=安装用户、mode 0600）。
 */
export async function healUserConfig(
  paths: HostPaths,
  connection: ResolvedHostConnection,
  account: HostUpgradeAccount | null,
): Promise<HostConfigHealResult> {
  const current = await readOptionalComputerConfig(paths.userConfigPath)
  if (current.exists && current.valid) return { healed: false, reason: 'user config valid' }
  if (connection.source !== 'root') {
    return { healed: false, reason: 'no root connection copy available' }
  }
  if (!account) return { healed: false, reason: 'install account unavailable' }
  await writeCanonicalComputerConfig(
    paths.userConfigPath,
    {
      computerId: connection.computerId,
      serverUrl: connection.serverUrl,
      computerToken: connection.computerToken,
    },
    { uid: account.uid, gid: account.gid, dataRoot: paths.dataRoot },
  )
  return {
    healed: true,
    reason: current.exists ? 'user config was invalid' : 'user config was missing',
  }
}

export interface HostUpgradeRuntimeOptions {
  paths: HostPaths
  account: HostUpgradeAccount
  fetchImpl: typeof fetch
  now: () => number
  sleep: (ms: number) => Promise<void>
  log: (line: string) => void
  platform?: NodeJS.Platform
}

/** 构造真实主机升级依赖：候选二进制以安装用户身份运行，服务操作走 systemctl。 */
export function createHostUpgradeDependencies(
  options: HostUpgradeRuntimeOptions,
): HostUpgradeDependencies {
  const platform = options.platform ?? process.platform
  const { account, paths } = options
  const runAsUser = (executable: string, args: string[]): string =>
    execFileSync(executable, args, {
      encoding: 'utf8',
      uid: account.uid,
      gid: account.gid,
      env: { ...process.env, HOME: account.home, USER: account.user, LOGNAME: account.user },
    })
  const macLabel = macosServiceLabel(paths.deployment)
  const macPlist = macosPlistPath(paths.deployment)
  const isLaunchdLoaded = (): boolean => {
    try {
      execFileSync('launchctl', ['print', `system/${macLabel}`], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  }
  return {
    download: (url, destination) => downloadToFile(url, destination, options.fetchImpl),
    extractBinary: async (archivePath, destinationDir) =>
      extractDaemonBinary(archivePath, destinationDir),
    runVersion: async (executable) => runAsUser(executable, ['--version']),
    runInspect: async (executable, dataRoot) => {
      const output = runAsUser(executable, ['daemon', 'inspect', '--data-root', dataRoot, '--json'])
      try {
        return JSON.parse(output) as unknown
      } catch (error) {
        throw new HostUpgradeError(
          'InvalidInspectResult',
          `daemon inspect output is not JSON: ${messageOf(error)}`,
        )
      }
    },
    prepareCandidate: async (executable) => {
      if (platform !== 'darwin') return
      // 解压目录是 root 建的，codesign 可能要在同目录写临时文件；先归属安装用户。
      try {
        chownSync(dirname(executable), account.uid, account.gid)
      } catch {
        // 非 root 环境（测试/开发）无权限，跳过：候选本身已 chown，codesign 仍可改其内容。
      }
      // 以安装用户身份 ad-hoc 重签；被签的就是随后 rename 进 dataRoot/bin 的那份（D1/D3）。
      ensureMacOSCodeSignature(executable, (args) => runAsUser('codesign', args))
    },
    reloadService: async () => {
      if (platform === 'linux') {
        execFileSync('systemctl', ['daemon-reload'], { stdio: 'inherit' })
        return
      }
      if (platform === 'darwin') {
        // 写 plist 后必须先 bootout 再 bootstrap 才会加载新定义；未加载时容忍。
        if (isLaunchdLoaded()) {
          execFileSync('launchctl', ['bootout', 'system', macPlist], { stdio: 'inherit' })
        }
        execFileSync('launchctl', ['bootstrap', 'system', macPlist], { stdio: 'inherit' })
        return
      }
      throw new HostUpgradeError(
        'UnsupportedPlatform',
        `host upgrade service reload is not implemented on ${platform}`,
      )
    },
    restartService: async () => {
      if (platform === 'linux') {
        execFileSync('systemctl', ['restart', linuxServiceName(paths.deployment)], {
          stdio: 'inherit',
        })
        return
      }
      if (platform === 'darwin') {
        execFileSync('launchctl', ['kickstart', '-k', `system/${macLabel}`], {
          stdio: 'inherit',
        })
        return
      }
      throw new HostUpgradeError(
        'UnsupportedPlatform',
        `host upgrade service restart is not implemented on ${platform}`,
      )
    },
    probeHealth: async () => {
      const probe = await probeInstalledBuildId({
        dataRoot: paths.dataRoot,
        fetchImpl: options.fetchImpl,
      })
      return {
        healthy: probe.installedBuildId !== null,
        buildId: probe.installedBuildId,
        reason: probe.reason,
      }
    },
    serviceDefinitionPath: () => {
      if (platform === 'linux') {
        return join(SYSTEMD_UNIT_DIR, `${linuxServiceName(paths.deployment)}.service`)
      }
      if (platform === 'darwin') return macosPlistPath(paths.deployment)
      return null
    },
    now: options.now,
    sleep: options.sleep,
    log: options.log,
  }
}

/**
 * 跑一次 host：读连接事实 → config 自愈 → 启动自愈 → 取健康 installedBuildId →
 * hostSync 上报并领取目标 → 有目标则执行升级 → 二次 sync 上报结果。
 *
 * 预期失败（配置缺失/损坏、本机 status 不可达、Server 请求失败、升级失败）都收敛为
 * \`ok:false\` 报告返回，不抛未捕获异常；由调用方记日志并以非零退出码结束本次 run。
 * 每次 run 都是独立进程，由 systemd timer / launchd StartInterval 每 10s 再次调用。
 */
/** 以 30s 硬超时执行一次 root-tick；子进程日志透传到 host 日志。 */
function runRootTickChild(dataRoot: string): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    execFile(
      join(dataRoot, 'bin', 'beecodeai'),
      ['daemon', 'root-tick', '--data-root', dataRoot],
      { timeout: ROOT_TICK_TIMEOUT_MS, killSignal: 'SIGKILL', encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (stdout) process.stdout.write(stdout)
        if (stderr) process.stderr.write(stderr)
        if (error) rejectPromise(error)
        else resolvePromise()
      },
    )
  })
}

export async function runHostOnce(
  dataRoot: string,
  dependencies: HostRunDependencies = {},
): Promise<HostRunReport> {
  const platform = dependencies.platform ?? process.platform
  const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch
  const now = dependencies.now ?? Date.now
  const sleep =
    dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const paths = resolveHostPaths(dataRoot)
  const report = emptyHostRunReport(paths)
  const log = (line: string): number => report.log.push(line)

  // 先以 root 回收 daemon 删不掉的任务目录，再走 hostSync；最多推迟一个硬超时（30s），
  // 失败不影响本 run 的升级职责。
  try {
    await (dependencies.rootTick ?? runRootTickChild)(paths.dataRoot)
    log('root-tick completed')
  } catch (error) {
    log(`root-tick failed: ${messageOf(error)}`)
  }

  let connection: ResolvedHostConnection
  try {
    connection = resolveHostConnection(paths)
  } catch (error) {
    const message = messageOf(error)
    log(`host run failed: ${message}`)
    report.error = { code: 'HostConfigUnavailable', message }
    return report
  }
  report.configPath = connection.configPath
  report.configSource = connection.source
  report.serverUrl = connection.serverUrl
  report.computerId = connection.computerId

  let account: HostUpgradeAccount | null = null
  let upgrader: HostUpgradeRunner | null = dependencies.upgrade ?? null
  if (upgrader === null && (platform === 'linux' || platform === 'darwin')) {
    try {
      account = resolveHostUpgradeAccount(paths, platform)
      upgrader = createHostUpgrader({
        dataRoot: paths.dataRoot,
        binaryPath: paths.daemonBinaryPath,
        account,
        dependencies: createHostUpgradeDependencies({
          paths,
          account,
          fetchImpl,
          now,
          sleep,
          log,
          platform,
        }),
      })
    } catch (error) {
      account = null
      log(`host upgrade unavailable: ${messageOf(error)}`)
    }
  }

  try {
    const heal = await healUserConfig(paths, connection, account)
    report.configHealed = heal.healed
    if (heal.healed) log(`user config: ${heal.reason}`)
  } catch (error) {
    const message = messageOf(error)
    log(`config heal failed: ${message}`)
    report.error = { code: 'ConfigHealFailed', message }
    return report
  }

  if (upgrader) {
    let recovery: HostRecoveryOutcome
    try {
      recovery = await upgrader.recover()
    } catch (error) {
      recovery = {
        present: false,
        healthy: false,
        rolledBack: false,
        health: null,
        error: { code: 'RecoveryFailed', message: messageOf(error) },
        steps: [],
      }
    }
    report.recovery = recovery
    if (recovery.rolledBack) {
      const message =
        recovery.health?.reason ??
        recovery.error?.message ??
        'previous upgrade did not become healthy'
      report.action = 'error'
      report.error = { code: 'StartupRecoveryRolledBack', message }
      await reportHostSync({
        connection,
        fetchImpl,
        now,
        sleep,
        request: { installedBuildId: null, status: 'failed', lastError: message },
        log,
      })
      log('startup recovery rolled back an uncommitted upgrade')
      return report
    }
    if (recovery.error) {
      report.action = 'error'
      report.error = recovery.error
      return report
    }
  }

  const probe = await probeInstalledBuildId({ dataRoot: paths.dataRoot, fetchImpl })
  report.installedBuildId = probe.installedBuildId
  report.installedReason = probe.reason

  let outcome: HostSyncOutcome
  try {
    outcome = await postHostSync({
      connection,
      request: { installedBuildId: probe.installedBuildId, status: 'ok' },
      fetchImpl,
      now,
      sleep,
    })
  } catch (error) {
    const message = messageOf(error)
    log(`hostSync failed: ${message}`)
    report.error = { code: 'HostSyncFailed', message }
    return report
  }

  if (outcome.kind === 'error') {
    report.attempts = outcome.attempts
    log(`hostSync failed: ${outcome.code}: ${outcome.message} (attempts=${outcome.attempts})`)
    report.error = { code: outcome.code, message: outcome.message }
    return report
  }

  report.attempts = 1
  if (outcome.kind === 'none') {
    report.ok = true
    report.action = 'none'
    log(
      `hostSync action=none installedBuildId=${probe.installedBuildId ?? 'none'} (${probe.reason})`,
    )
    return report
  }

  report.action = 'install'
  report.target = outcome.plan
  log(
    `hostSync action=install buildId=${outcome.plan.buildId} url=${outcome.plan.url} sha256=${outcome.plan.sha256}`,
  )
  if (!upgrader) {
    if (platform === 'linux' || platform === 'darwin') {
      report.error = {
        code: 'HostUpgradeUnavailable',
        message: 'host upgrade dependencies are unavailable on this machine',
      }
      return report
    }
    report.ok = true
    log(`host upgrade is not implemented on ${platform}; recorded target only`)
    return report
  }

  const result = await upgrader.apply(outcome.plan)
  report.upgrade = result
  if (result.ok) {
    report.ok = true
    await reportHostSync({
      connection,
      fetchImpl,
      now,
      sleep,
      request: { installedBuildId: outcome.plan.buildId, status: 'ok' },
      log,
    })
    return report
  }

  const after = await probeInstalledBuildId({ dataRoot: paths.dataRoot, fetchImpl })
  report.installedBuildId = after.installedBuildId
  report.ok = false
  report.error = { code: result.code, message: result.message }
  await reportHostSync({
    connection,
    fetchImpl,
    now,
    sleep,
    request: {
      installedBuildId: after.installedBuildId,
      status: 'failed',
      lastError: result.message,
    },
    log,
  })
  return report
}

/** 二次 sync 只用于上报结果；失败不覆盖本次 run 的错误结论，仅记日志。 */
async function reportHostSync(options: {
  connection: ResolvedHostConnection
  fetchImpl: typeof fetch
  now: () => number
  sleep: (ms: number) => Promise<void>
  request: { installedBuildId: string | null; status: 'ok' | 'failed'; lastError?: string | null }
  log: (line: string) => void
}): Promise<void> {
  try {
    await postHostSync({
      connection: options.connection,
      request: options.request,
      fetchImpl: options.fetchImpl,
      now: options.now,
      sleep: options.sleep,
    })
  } catch (error) {
    options.log(`hostSync report failed: ${messageOf(error)}`)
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
   * libexec/beecodeai-host-<代号>/beecodeai 的构建号（Linux host 实际已装版本）；
   * 不存在/读取失败为 null。macOS 暂不提供（T3）。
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
 * `daemon host` 失败会写多行结构化错误（默认 TOON、`--json` 时为 JSON）。从最后一行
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
 * - 非 0 → 取 host stderr 最后一条非空行（`daemon host` 的 writeError 落 StandardErrorPath），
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
    lastError: deps.readLastError(label, join(dataRoot, 'logs')),
    upgradePending: deps.exists(daemonBinaryBackupPath(binaryPath)),
  }
}
