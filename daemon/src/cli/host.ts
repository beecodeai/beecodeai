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

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import {
  parseComputerConfig,
  parseComputerConfigText,
} from '../../install-support/config-contract.mjs'
import { buildId } from '../build-id'
import { getEnvSuffixFor, linuxServiceName, macosServiceLabel } from '../env-config'
import { generateServiceFile, quoteSystemdWord } from './daemon-service-linux'
import { macosLogName, macosLogsDir, macosPlistPath } from './daemon-service-macos'
import { generateWindowsTaskScript, WINDOWS_TASK_NAME } from './daemon-service-windows'
import {
  type HostSyncInstallPlan,
  type HostSyncOutcome,
  postHostSync,
  probeInstalledBuildId,
} from './host-sync'
import { buildLaunchDaemonEnvironment, generateLaunchDaemonPlist } from './launch-daemon'

/** 部署数据根目录名前缀：`~/.beecodeai-<代号>`（prod 为 `~/.beecodeai`）。 */
const DATA_ROOT_PREFIX = '.beecodeai'
const DEPLOYMENT_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/

const HOST_BINARY_ROOT = '/usr/local/libexec'
const HOST_CONFIG_DIR = '/etc/beecodeai'
const SYSTEMD_UNIT_DIR = '/etc/systemd/system'

/**
 * 从 data-root 目录名推导部署代号（唯一来源，不读 BEECODEAI_ENV）。
 *
 * 与 env-config 的 getDeploymentDir 互为逆运算：`~/.beecodeai-v6` → v6，
 * `~/.beecodeai` → prod（prod 无后缀）。
 */
export function deploymentFromDataRoot(dataRoot: string): string {
  const name = basename(resolve(dataRoot))
  let code: string
  if (name === DATA_ROOT_PREFIX) code = 'prod'
  else if (name.startsWith(`${DATA_ROOT_PREFIX}-`)) code = name.slice(DATA_ROOT_PREFIX.length + 1)
  else
    throw new Error(
      `invalid daemon data root "${dataRoot}" (expected directory named ${DATA_ROOT_PREFIX}-<deployment>)`,
    )
  if (!DEPLOYMENT_CODE_PATTERN.test(code)) {
    throw new Error(`invalid deployment code "${code}" derived from data root "${dataRoot}"`)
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
  // 复用 daemon 的部署后缀口径：prod → 无后缀，其余 → -<代号>。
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

// ─── host 服务定义 ────────────────────────────────────────────────

/** host 服务定义：oneshot、root、跑一次 `daemon host --data-root`。 */
export function generateHostServiceFile(options: {
  executablePath: string
  dataRoot: string
}): string {
  const execStart = [options.executablePath, 'daemon', 'host', '--data-root', options.dataRoot]
    .map(quoteSystemdWord)
    .join(' ')
  return `[Unit]
Description=BeeCodeAI Host — daemon upgrade agent
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=root
ExecStart=${execStart}
TimeoutStartSec=0
`
}

/** host timer 定义：开机 10s 后启动，之后每 10s 触发一次。 */
export function generateHostTimerFile(deployment: string): string {
  const unit = hostUnitBase(deployment)
  return `[Unit]
Description=BeeCodeAI Host timer

[Timer]
OnBootSec=10s
OnUnitActiveSec=10s
AccuracySec=1s
Unit=${unit}.service

[Install]
WantedBy=timers.target
`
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
    throw new Error(
      `invalid host config JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('host config must be an object')
  }
  const record = value as Record<string, unknown>
  const { serverUrl, computerId, computerToken, deployment, dataRoot } = record
  const base = parseComputerConfig({ serverUrl, computerId, computerToken })
  if (typeof deployment !== 'string' || deployment.length === 0) {
    throw new Error('host config deployment must be a non-empty string')
  }
  if (typeof dataRoot !== 'string' || !isAbsolute(dataRoot)) {
    throw new Error('host config dataRoot must be an absolute path')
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
  account?: InspectAccount
}): ServiceInspection {
  const { platform, deployment, dataRoot } = options
  if (platform === 'linux') {
    const account = options.account
    if (!account) throw new Error('linux service inspection requires the install account')
    const name = linuxServiceName(deployment)
    return {
      kind: 'systemd',
      name,
      path: join(SYSTEMD_UNIT_DIR, `${name}.service`),
      content: generateServiceFile({
        cwd: account.home,
        home: account.home,
        executablePath: join(dataRoot, 'bin', 'beecodeai'),
        user: account.user,
        group: account.group,
        deployment,
      }),
    }
  }
  if (platform === 'darwin') {
    const account = options.account
    if (!account) throw new Error('macOS service inspection requires the install account')
    const label = macosServiceLabel(deployment)
    const logsDir = macosLogsDir(deployment, account.home)
    const logName = macosLogName(deployment)
    return {
      kind: 'launchd',
      name: label,
      path: macosPlistPath(deployment),
      content: generateLaunchDaemonPlist({
        label,
        cwd: account.home,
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
    const root = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'BeeCodeAI')
    return {
      kind: 'windows',
      name: WINDOWS_TASK_NAME,
      path: WINDOWS_TASK_NAME,
      content: generateWindowsTaskScript({
        executablePath: join(root, 'beecodeai.exe'),
        hostExecutablePath: join(root, 'beecodeai-desktop.exe'),
        workingDirectory: root,
        logPath: join(root, 'logs', 'daemon.log'),
        taskName: WINDOWS_TASK_NAME,
      }),
    }
  }
  throw new Error(`daemon inspect is not supported on platform: ${platform}`)
}

/** 由 data-root owner 解析 Linux 安装账号（安装时已 chown）。 */
export function resolveLinuxAccountByUid(
  uid: number,
  readPasswd: (uid: number) => string = defaultReadPasswd,
  readGroup: (gid: number) => string = defaultReadGroup,
): InspectAccount {
  const fields = readPasswd(uid).trim().split(':')
  if (fields.length < 7) throw new Error(`invalid passwd entry for uid ${uid}`)
  const user = fields[0] ?? ''
  const gid = Number(fields[3])
  const home = fields[5] ?? ''
  const shell = fields[6] ?? ''
  if (!user || !Number.isSafeInteger(gid) || gid < 0 || !isAbsolute(home)) {
    throw new Error(`invalid passwd entry for uid ${uid}`)
  }
  const group = (readGroup(gid).trim().split(':')[0] ?? '').trim()
  if (!group) throw new Error(`invalid group entry for gid ${gid}`)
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

  async install(input: {
    dataRoot: string
    sourceExecutable: string
    config: HostConnectionConfig
  }): Promise<LinuxHostInstallResult> {
    const binary = hostBinaryPath(this.deployment)
    await this.dependencies.copyExecutable(input.sourceExecutable, binary)
    await this.dependencies.writeRootFile(
      hostServiceFile(this.deployment),
      generateHostServiceFile({ executablePath: binary, dataRoot: input.dataRoot }),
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
    await this.dependencies.runSystemctl([
      'enable',
      '--now',
      `${hostUnitBase(this.deployment)}.timer`,
    ])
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
      throw new Error(`host connection config does not match data root: ${rootPath}`)
    }
    return { ...config, configPath: rootPath, source: 'root' }
  } catch (error) {
    if (!isEnoent(error)) throw error
  }

  let text: string
  try {
    text = readFileSync(paths.userConfigPath, 'utf8')
  } catch (error) {
    throw new Error(
      `host connection config unavailable: ${rootPath} (missing) and ${paths.userConfigPath} (${messageOf(error)})`,
    )
  }
  let base: ReturnType<typeof parseComputerConfig>
  try {
    base = parseComputerConfigText(text)
  } catch (error) {
    throw new Error(`host user config is invalid: ${paths.userConfigPath}: ${messageOf(error)}`)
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
}

export interface HostRunReport {
  ok: boolean
  deployment: string
  dataRoot: string
  /** host 二进制自身构建号；仅作诊断，不代表已装版本。 */
  buildId: string
  configPath: string | null
  configSource: 'root' | 'user' | null
  serverUrl: string | null
  computerId: number | null
  installedBuildId: string | null
  installedReason: string
  action: 'none' | 'install' | 'error'
  target: HostSyncInstallPlan | null
  attempts: number
  error: { code: string; message: string } | null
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
    serverUrl: null,
    computerId: null,
    installedBuildId: null,
    installedReason: 'not probed',
    action: 'error',
    target: null,
    attempts: 0,
    error: null,
    log: [],
  }
}

/**
 * 跑一次 host：读连接事实 → 取健康 installedBuildId → hostSync 上报并领取目标。
 *
 * 本任务只记录目标，不下载/校验/替换二进制（升级引擎见 T6），且不写任何 JSON 状态（C3）。
 * 预期失败（配置缺失/损坏、本机 status 不可达、Server 请求失败）都收敛为 `ok:false`
 * 报告返回，不抛未捕获异常；由调用方记日志并以非零退出码结束本次 run。
 * 每次 run 都是独立进程，由 systemd timer / launchd StartInterval 每 10s 再次调用。
 */
export async function runHostOnce(
  dataRoot: string,
  dependencies: HostRunDependencies = {},
): Promise<HostRunReport> {
  const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch
  const paths = resolveHostPaths(dataRoot)
  const report = emptyHostRunReport(paths)
  const log = (line: string): number => report.log.push(line)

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
  log(`connection config: ${connection.configPath} (${connection.source})`)

  const probe = await probeInstalledBuildId({ dataRoot: paths.dataRoot, fetchImpl })
  report.installedBuildId = probe.installedBuildId
  report.installedReason = probe.reason
  log(`installed buildId: ${probe.installedBuildId ?? 'none'} (${probe.reason})`)

  let outcome: HostSyncOutcome
  try {
    outcome = await postHostSync({
      connection,
      request: { installedBuildId: probe.installedBuildId, status: 'ok' },
      fetchImpl,
      ...(dependencies.now ? { now: dependencies.now } : {}),
      ...(dependencies.sleep ? { sleep: dependencies.sleep } : {}),
    })
  } catch (error) {
    const message = messageOf(error)
    log(`hostSync failed: ${message}`)
    report.error = { code: 'hostSyncFailed', message }
    return report
  }

  if (outcome.kind === 'error') {
    report.attempts = outcome.attempts
    log(`hostSync failed: ${outcome.code}: ${outcome.message} (attempts=${outcome.attempts})`)
    report.error = { code: outcome.code, message: outcome.message }
    return report
  }

  report.attempts = 1
  report.ok = true
  if (outcome.kind === 'install') {
    report.action = 'install'
    report.target = outcome.plan
    log(
      `hostSync action=install buildId=${outcome.plan.buildId} url=${outcome.plan.url} sha256=${outcome.plan.sha256}`,
    )
    log('T5 records the target only; download/verify/replace is handled by T6')
    return report
  }
  report.action = 'none'
  log('hostSync action=none')
  return report
}
