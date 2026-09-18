/**
 * host 升级引擎（§4.7 步骤 5）—— 一次 host run 内的下载/校验/替换/服务定义/重启/健康门禁/回滚。
 *
 * 设计要点：
 * - host 不写任何 JSON 状态（C3）：`<binary>.bak` 的存在即"有一次未提交的升级"。
 * - 候选二进制始终以安装用户身份运行（--version / daemon inspect），不把 root 交给候选程序。
 * - 服务定义写回前只保留安装期显式端口（--port 写入的 Environment=BEECODEAI_PORT）；
 *   资源档（CPUQuota/MemoryHigh/MemoryMax/IOWeight 等）按当前主机重新生成、不保留旧值
 *   （理由见下方「安装期 override 保真」）。
 * - 所有失败收敛为有界错误并尽力回滚；回滚失败在报告中显式标记。
 */

import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { HostSyncInstallPlan } from './host-sync'

/** 后健康门禁：要求连续健康多长时间。 */
export const HEALTH_STABLE_MS = 30_000
/** 后健康门禁：首次健康的最长等待（之后还要再连续稳定 HEALTH_STABLE_MS）。 */
export const HEALTH_TIMEOUT_MS = 60_000
/** 健康门禁轮询间隔。 */
export const HEALTH_POLL_MS = 1_000

export const DAEMON_BINARY_BACKUP_SUFFIX = '.bak'
export const SERVICE_DEFINITION_BACKUP_SUFFIX = '.bak'

/** 下载临时文件名的前缀（与 dataRoot/bin 同目录，保证 rename 同文件系统）。 */
const DOWNLOAD_TEMP_PREFIX = '.beecodeai-upgrade-'

export function daemonBinaryBackupPath(binaryPath: string): string {
  return `${binaryPath}${DAEMON_BINARY_BACKUP_SUFFIX}`
}

export function serviceDefinitionBackupPath(servicePath: string): string {
  return `${servicePath}${SERVICE_DEFINITION_BACKUP_SUFFIX}`
}

// ─── 安装期 override 保真 ─────────────────────────────────────────

/**
 * 生成器只在「显式安装事实」上「有则写、无则省略」：
 * - Linux：`--port` 写出的 `Environment=BEECODEAI_PORT`（其余 CPUQuota/MemoryHigh/
 *   MemoryMax/IOWeight 每次都会写，无法区分安装期显式值与旧版本默认值）。
 * - macOS：`--port` 写出的 `<key>BEECODEAI_PORT</key>`（`buildLaunchDaemonEnvironment`
 *   仅当 port 给出时才带该 key）。
 *
 * 因此升级写定义只保留显式端口这一项安装事实（T4 绑定/审查清单 C）；`BEECODEAI_DIR`
 * 等 env 派生值与资源档不保留——它们是开发/测试覆盖或旧版本默认值，不是受支持的跨升级
 * 合同，保留会把旧默认值永久钉死、让新版本默认调整无法生效（T6 审查清单 D 的取舍）。
 */
const SYSTEMD_PORT_PREFIX = 'Environment=BEECODEAI_PORT='
const PLIST_PORT_KEY = 'BEECODEAI_PORT'

function firstLineWithPrefix(content: string, prefix: string): string | null {
  for (const line of content.split('\n')) {
    if (line.startsWith(prefix)) return line
  }
  return null
}

function mergeSystemdPortOverride(existingContent: string, generatedContent: string): string {
  const existingPort = firstLineWithPrefix(existingContent, SYSTEMD_PORT_PREFIX)
  if (!existingPort) return generatedContent
  const lines = generatedContent.split('\n')
  const index = lines.findIndex((line) => line.startsWith(SYSTEMD_PORT_PREFIX))
  if (index >= 0) {
    lines[index] = existingPort
    return lines.join('\n')
  }
  // 候选定义没有端口行（inspect 不带 --port），按生成器顺序插回 IDLE 行之前。
  const idleIndex = lines.findIndex((line) =>
    line.startsWith('Environment=BEECODEAI_IDLE_TIMEOUT_MS='),
  )
  const anchor =
    idleIndex >= 0
      ? idleIndex
      : lines.findIndex((line) => line.startsWith('Environment=BEECODEAI_ENV=')) + 1
  lines.splice(anchor, 0, existingPort)
  return lines.join('\n')
}

/** 从已装 plist 读显式端口值（`<key>BEECODEAI_PORT</key>\n\t\t\t<string>N</string>`）。 */
function launchDaemonPort(existingContent: string): string | null {
  const pattern = new RegExp(
    `<key>${PLIST_PORT_KEY}</key>[ \\t]*\\n[ \\t]*<string>([0-9]+)</string>`,
  )
  const match = pattern.exec(existingContent)
  return match?.[1] ?? null
}

/**
 * 保留已装 plist 的显式端口：候选 plist（inspect 不带 --port）没有端口 key 时，
 * 按生成器顺序插回 BEECODEAI_ENV 之后，使「端口是唯一 override」时 merged == 已装定义。
 */
function mergeLaunchDaemonPortOverride(existingContent: string, generatedContent: string): string {
  const port = launchDaemonPort(existingContent)
  if (port === null) return generatedContent
  if (generatedContent.includes(`<key>${PLIST_PORT_KEY}</key>`)) return generatedContent
  // 与 Linux systemd merge 对齐：插在生器会写端口的位置，不触发无谓的定义重写/reload。
  const anchor = /(\t\t\t<key>BEECODEAI_ENV<\/key>\n\t\t\t<string>[^<]*<\/string>)/
  if (!anchor.test(generatedContent)) return generatedContent
  const block = `\n\t\t\t<key>${PLIST_PORT_KEY}</key>\n\t\t\t<string>${port}</string>`
  return generatedContent.replace(anchor, `$1${block}`)
}

/**
 * 保留安装期显式端口；按候选定义格式（systemd / launchd plist）选择合并方式。
 * 无端口安装返回候选原文，绝不写死随机端口。
 */
export function mergeInstallTimeOverrides(
  existingContent: string | null,
  generatedContent: string,
): string {
  if (!existingContent) return generatedContent
  if (generatedContent.includes('<plist'))
    return mergeLaunchDaemonPortOverride(existingContent, generatedContent)
  return mergeSystemdPortOverride(existingContent, generatedContent)
}

// ─── 健康门禁 ─────────────────────────────────────────────────────

export interface HostHealthSnapshot {
  healthy: boolean
  buildId: string | null
  /** 不可用原因（用于日志与 lastError 摘要）。 */
  reason: string
}

export interface StableHealthOptions {
  /** null = 只要求健康，不校验 buildId（启动自愈用）。 */
  expectedBuildId: string | null
  stableMs?: number
  timeoutMs?: number
  pollMs?: number
  now(): number
  sleep(ms: number): Promise<void>
  probe(): Promise<HostHealthSnapshot>
}

/**
 * 等待"连续健康"：首次健康的最长等待 timeoutMs，之后必须连续命中 stableMs 才算通过。
 * 任一次探测失败或 buildId 不符都会重置稳定起点。超时返回最后一次读数。
 */
export async function monitorStableHealth(
  options: StableHealthOptions,
): Promise<HostHealthSnapshot> {
  const stableMs = options.stableMs ?? HEALTH_STABLE_MS
  const timeoutMs = options.timeoutMs ?? HEALTH_TIMEOUT_MS
  const pollMs = options.pollMs ?? HEALTH_POLL_MS
  const startedAt = options.now()
  const hardDeadline = startedAt + timeoutMs + stableMs
  let stableSince: number | null = null
  let last: HostHealthSnapshot = { healthy: false, buildId: null, reason: 'not probed' }
  for (;;) {
    last = await options.probe()
    const at = options.now()
    const matches =
      last.healthy && (options.expectedBuildId === null || last.buildId === options.expectedBuildId)
    if (matches) {
      if (stableSince === null) stableSince = at
      if (at - stableSince >= stableMs) return last
    } else {
      stableSince = null
    }
    if (at >= hardDeadline) return last
    await options.sleep(pollMs)
  }
}

// ─── 依赖注入 ─────────────────────────────────────────────────────

export interface HostUpgradeAccount {
  user: string
  uid: number
  gid: number
  home: string
}

export interface HostUpgradeDependencies {
  /** 下载到 destination，返回流式计算出的 sha256（hex）。 */
  download(url: string, destination: string): Promise<string>
  /**
   * 从平台包（tar.gz/zip）解出 beecodeai 二进制到 destinationDir，返回二进制绝对路径。
   * 服务器下发的 path 是平台包，不是裸二进制；前检查/替换都针对解出的二进制。
   */
  extractBinary(archivePath: string, destinationDir: string): Promise<string>
  /** 以安装用户身份运行候选二进制 --version，返回构建号文本。 */
  runVersion(executable: string): Promise<string>
  /** 以安装用户身份运行候选二进制 daemon inspect --data-root <root> --json，返回解析后的 JSON。 */
  runInspect(executable: string, dataRoot: string): Promise<unknown>
  /**
   * 候选二进制的平台后处理：macOS 在 `--version` **之前**以安装用户身份做 ad-hoc 重签
   * （arm64 未签名二进制无法执行）；Linux 缺省无操作。调用时候选已 chmod/chown。
   */
  prepareCandidate?(executable: string): Promise<void>
  /**
   * 写定义后 reload：Linux=`systemctl daemon-reload`；
   * macOS=`launchctl bootout`（容忍未加载）+`bootstrap`。
   */
  reloadService(): Promise<void>
  /** 重启本部署 daemon 服务：Linux=`systemctl restart`；macOS=`launchctl kickstart -k`。 */
  restartService(): Promise<void>
  probeHealth(): Promise<HostHealthSnapshot>
  /** 本部署服务定义的应写路径；null = 该平台不支持升级（T6/T7 仅 Linux/macOS）。 */
  serviceDefinitionPath(): string | null
  now(): number
  sleep(ms: number): Promise<void>
  log(line: string): void
}

export interface HostUpgradeRunner {
  recover(): Promise<HostRecoveryOutcome>
  apply(plan: HostSyncInstallPlan): Promise<HostUpgradeOutcome>
}

export interface HostRecoveryOutcome {
  /** 是否存在未提交的 .bak。 */
  present: boolean
  /** 健康门禁是否通过（通过 = 上次升级其实已完成，只是没删 .bak）。 */
  healthy: boolean
  /** 是否执行了回滚。 */
  rolledBack: boolean
  /** 健康门禁读数（present 时）。 */
  health: HostHealthSnapshot | null
  error: { code: string; message: string } | null
  steps: string[]
}

export interface HostUpgradeSuccess {
  ok: true
  buildId: string
  steps: string[]
}

export interface HostUpgradeFailure {
  ok: false
  code: string
  message: string
  rolledBack: boolean
  steps: string[]
}

export type HostUpgradeOutcome = HostUpgradeSuccess | HostUpgradeFailure

export class HostUpgradeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'HostUpgradeError'
  }
}

export interface HostUpgradeOptions {
  dataRoot: string
  binaryPath: string
  account: HostUpgradeAccount
  dependencies: HostUpgradeDependencies
}

interface ServiceInspection {
  buildId: string
  service: { kind: string; name: string; path: string; content: string }
}

function parseServiceInspection(raw: unknown): ServiceInspection {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostUpgradeError('InvalidInspectResult', 'daemon inspect output is not an object')
  }
  const record = raw as Record<string, unknown>
  const service = record.service
  if (service === null || typeof service !== 'object' || Array.isArray(service)) {
    throw new HostUpgradeError('InvalidInspectResult', 'daemon inspect output has no service')
  }
  const serviceRecord = service as Record<string, unknown>
  for (const field of ['kind', 'name', 'path', 'content'] as const) {
    if (typeof serviceRecord[field] !== 'string' || serviceRecord[field] === '') {
      throw new HostUpgradeError(
        'InvalidInspectResult',
        `daemon inspect service.${field} must be a non-empty string`,
      )
    }
  }
  if (typeof record.buildId !== 'string' || record.buildId === '') {
    throw new HostUpgradeError('InvalidInspectResult', 'daemon inspect output has no buildId')
  }
  return {
    buildId: record.buildId,
    service: {
      kind: serviceRecord.kind as string,
      name: serviceRecord.name as string,
      path: serviceRecord.path as string,
      content: serviceRecord.content as string,
    },
  }
}

function statModeOrNull(path: string): number | null {
  try {
    const metadata = lstatSync(path)
    return metadata.mode & 0o777
  } catch {
    return null
  }
}

/**
 * host 以 root 运行，文件所有权才可切到 install 用户 / root；非 root 环境（单元测试）
 * 跳过 chown（同 uid 场景本可成功，跨 uid 必然 EPERM）。生产路径由 systemd User=root 保证。
 */
function chownIfPrivileged(path: string, uid: number, gid: number): void {
  if (typeof process.getuid === 'function' && process.getuid() !== 0) return
  chownSync(path, uid, gid)
}

function writeFileAtomicSync(
  path: string,
  content: string,
  mode: number,
  uid: number,
  gid: number,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 })
  const temporary = join(dirname(path), `.${randomUUID()}.upgrade.tmp`)
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode })
    chownIfPrivileged(temporary, uid, gid)
    chmodSync(temporary, mode)
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function copyFileAtomicSync(
  source: string,
  destination: string,
  mode: number,
  uid: number,
  gid: number,
): void {
  mkdirSync(dirname(destination), { recursive: true, mode: 0o755 })
  const temporary = join(dirname(destination), `.${randomUUID()}.upgrade.tmp`)
  try {
    copyFileSync(source, temporary)
    chmodSync(temporary, mode)
    chownIfPrivileged(temporary, uid, gid)
    renameSync(temporary, destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function toError(error: unknown): { code: string; message: string } {
  if (error instanceof HostUpgradeError) return { code: error.code, message: error.message }
  return { code: 'UpgradeFailed', message: error instanceof Error ? error.message : String(error) }
}

export function createHostUpgrader(options: HostUpgradeOptions): HostUpgradeRunner {
  return new HostUpgrader(options)
}

class HostUpgrader implements HostUpgradeRunner {
  constructor(private readonly options: HostUpgradeOptions) {}

  private get deps(): HostUpgradeDependencies {
    return this.options.dependencies
  }

  private get backupPath(): string {
    return daemonBinaryBackupPath(this.options.binaryPath)
  }

  async recover(): Promise<HostRecoveryOutcome> {
    const steps: string[] = []
    // 上次 run 若在中途被杀，binDir 里会留下下载包/解压目录；启动时无条件清掉（F3 零残留）。
    this.cleanupStaleWorkDirs()
    if (!existsSync(this.backupPath)) {
      return { present: false, healthy: false, rolledBack: false, health: null, error: null, steps }
    }
    steps.push('found uncommitted .bak; running startup health gate')
    this.deps.log(steps[0] as string)
    let health: HostHealthSnapshot
    try {
      health = await monitorStableHealth({
        expectedBuildId: null,
        now: this.deps.now,
        sleep: this.deps.sleep,
        probe: this.deps.probeHealth,
      })
    } catch (error) {
      const failure = toError(error)
      health = { healthy: false, buildId: null, reason: failure.message }
    }
    if (health.healthy) {
      this.commit()
      const line = 'previous upgrade was healthy; removed uncommitted .bak'
      steps.push(line)
      this.deps.log(line)
      return { present: true, healthy: true, rolledBack: false, health, error: null, steps }
    }
    try {
      await this.restoreFromBackup()
      this.commit()
      const line = `rolled back failed upgrade: ${health.reason}`
      steps.push(line)
      this.deps.log(line)
      return { present: true, healthy: false, rolledBack: true, health, error: null, steps }
    } catch (error) {
      const failure = toError(error)
      return { present: true, healthy: false, rolledBack: false, health, error: failure, steps }
    }
  }

  /** 清理 binDir 中遗留的 `.beecodeai-upgrade-*` 下载/解压临时项（崩溃后的残留）。 */
  private cleanupStaleWorkDirs(): void {
    const binDir = dirname(this.options.binaryPath)
    let entries: string[]
    try {
      entries = readdirSync(binDir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.startsWith(DOWNLOAD_TEMP_PREFIX)) continue
      rmSync(join(binDir, entry), { recursive: true, force: true })
    }
  }

  async apply(plan: HostSyncInstallPlan): Promise<HostUpgradeOutcome> {
    const steps: string[] = []
    const log = (line: string): void => {
      steps.push(line)
      this.deps.log(line)
    }
    const binDir = dirname(this.options.binaryPath)
    const workId = randomUUID()
    const archivePath = join(binDir, `${DOWNLOAD_TEMP_PREFIX}${workId}-${basename(plan.path)}`)
    const extractDir = join(binDir, `${DOWNLOAD_TEMP_PREFIX}${workId}.d`)
    let candidateBinary: string | null = null
    let backupCreated = false

    const cleanupWork = (): void => {
      rmSync(archivePath, { force: true })
      rmSync(extractDir, { recursive: true, force: true })
    }

    try {
      mkdirSync(binDir, { recursive: true, mode: 0o755 })
      log(`downloading ${plan.url}`)
      const sha256 = await this.deps.download(plan.url, archivePath)
      if (sha256 !== plan.sha256) {
        throw new HostUpgradeError(
          'ChecksumMismatch',
          `downloaded sha256 ${sha256} does not match target ${plan.sha256}`,
        )
      }
      log('download checksum verified')

      candidateBinary = await this.deps.extractBinary(archivePath, extractDir)
      // 先给候选可执行位与安装用户属主，再以安装用户跑 --version（A2）；否则 posix_spawn EACCES。
      const binaryMode = statModeOrNull(this.options.binaryPath) ?? 0o755
      chmodSync(candidateBinary, binaryMode)
      chownIfPrivileged(candidateBinary, this.options.account.uid, this.options.account.gid)
      // macOS 必须先重签再执行（未签名 arm64 二进制会被内核拒绝）；被签的就是将 rename 的那份。
      await this.deps.prepareCandidate?.(candidateBinary)

      const version = (await this.deps.runVersion(candidateBinary)).trim()
      if (version !== plan.buildId) {
        throw new HostUpgradeError(
          'VersionMismatch',
          `candidate --version "${version}" does not match target ${plan.buildId}`,
        )
      }
      log(`candidate --version ${version}`)

      this.createBinaryBackup(binaryMode)
      backupCreated = true
      log('created uncommitted .bak')

      renameSync(candidateBinary, this.options.binaryPath)
      candidateBinary = null
      log('replaced daemon binary')

      const inspection = parseServiceInspection(
        await this.deps.runInspect(this.options.binaryPath, this.options.dataRoot),
      )
      if (inspection.buildId !== plan.buildId) {
        throw new HostUpgradeError(
          'VersionMismatch',
          `candidate inspect buildId "${inspection.buildId}" does not match target ${plan.buildId}`,
        )
      }
      const expectedPath = this.deps.serviceDefinitionPath()
      if (expectedPath !== null && inspection.service.path !== expectedPath) {
        throw new HostUpgradeError(
          'ServiceDefinitionPathMismatch',
          `candidate service definition path ${inspection.service.path} does not match expected ${expectedPath}`,
        )
      }
      await this.writeServiceDefinitionIfChanged(inspection, log)

      await this.deps.restartService()
      log('daemon restarted')

      const health = await monitorStableHealth({
        expectedBuildId: plan.buildId,
        now: this.deps.now,
        sleep: this.deps.sleep,
        probe: this.deps.probeHealth,
      })
      if (!health.healthy || health.buildId !== plan.buildId) {
        throw new HostUpgradeError('HealthGateFailed', health.reason)
      }
      log(`health gate passed (buildId=${health.buildId})`)

      this.commit()
      backupCreated = false
      cleanupWork()
      log('upgrade committed')
      return { ok: true, buildId: plan.buildId, steps }
    } catch (error) {
      cleanupWork()
      const failure = toError(error)
      let rolledBack = false
      if (backupCreated) {
        try {
          await this.restoreFromBackup()
          this.commit()
          backupCreated = false
          rolledBack = true
          log(`rolled back: ${failure.message}`)
        } catch (rollbackError) {
          const rollbackFailure = toError(rollbackError)
          log(`rollback failed: ${rollbackFailure.message}`)
          return {
            ok: false,
            code: 'RollbackFailed',
            message: `${failure.message}; rollback failed: ${rollbackFailure.message}`,
            rolledBack: false,
            steps,
          }
        }
      }
      return { ok: false, code: failure.code, message: failure.message, rolledBack, steps }
    }
  }

  private createBinaryBackup(mode: number): void {
    copyFileAtomicSync(
      this.options.binaryPath,
      this.backupPath,
      mode,
      this.options.account.uid,
      this.options.account.gid,
    )
  }

  private async writeServiceDefinitionIfChanged(
    inspection: ServiceInspection,
    log: (line: string) => void,
  ): Promise<void> {
    const servicePath = inspection.service.path
    const existingContent = existsSync(servicePath) ? readFileSync(servicePath, 'utf8') : null
    const mergedContent = mergeInstallTimeOverrides(existingContent, inspection.service.content)
    if (existingContent === mergedContent) {
      log(`service definition unchanged ${servicePath}`)
      return
    }
    if (existingContent !== null) {
      writeFileAtomicSync(serviceDefinitionBackupPath(servicePath), existingContent, 0o644, 0, 0)
    }
    writeFileAtomicSync(servicePath, mergedContent, 0o644, 0, 0)
    await this.deps.reloadService()
    log(`updated service definition ${servicePath}`)
  }

  private async restoreFromBackup(): Promise<void> {
    const binaryMode = statModeOrNull(this.backupPath) ?? 0o755
    copyFileAtomicSync(
      this.backupPath,
      this.options.binaryPath,
      binaryMode,
      this.options.account.uid,
      this.options.account.gid,
    )
    const servicePath = this.deps.serviceDefinitionPath()
    if (servicePath !== null) {
      const serviceBackup = serviceDefinitionBackupPath(servicePath)
      if (existsSync(serviceBackup)) {
        copyFileAtomicSync(serviceBackup, servicePath, 0o644, 0, 0)
      }
    }
    await this.deps.reloadService()
    await this.deps.restartService()
  }

  private commit(): void {
    rmSync(this.backupPath, { force: true })
    const servicePath = this.deps.serviceDefinitionPath()
    if (servicePath !== null) {
      rmSync(serviceDefinitionBackupPath(servicePath), { force: true })
    }
  }
}

/** 读取文件头 4 字节，识别 gzip (`1f 8b`) / zip (`PK`) 平台包；其余按裸二进制处理。 */
function detectArchiveKind(archivePath: string): 'tar.gz' | 'zip' | 'raw' {
  const descriptor = openSync(archivePath, 'r')
  try {
    const header = Buffer.alloc(4)
    const read = readSync(descriptor, header, 0, header.length, 0)
    if (read >= 2 && header[0] === 0x1f && header[1] === 0x8b) return 'tar.gz'
    if (read >= 2 && header[0] === 0x50 && header[1] === 0x4b) return 'zip'
    return 'raw'
  } finally {
    closeSync(descriptor)
  }
}

/**
 * 从平台包解出 beecodeai 二进制到 destinationDir，返回二进制绝对路径。
 *
 * 按**文件头**识别包类型（临时文件名可能不带扩展名），不依赖 path 扩展名：
 * gzip → `tar -xzf`，zip → `unzip`，其他 → 视为裸二进制直接复制（T6 覆盖 Linux）。
 */
export function extractDaemonBinary(archivePath: string, destinationDir: string): string {
  mkdirSync(destinationDir, { recursive: true, mode: 0o755 })
  const kind = detectArchiveKind(archivePath)
  if (kind === 'tar.gz') {
    execFileSync('tar', ['-xzf', archivePath, '-C', destinationDir, 'beecodeai'], { stdio: 'pipe' })
  } else if (kind === 'zip') {
    execFileSync('unzip', ['-o', '-q', archivePath, 'beecodeai', '-d', destinationDir], {
      stdio: 'pipe',
    })
  } else {
    copyFileSync(archivePath, join(destinationDir, 'beecodeai'))
  }
  const binary = join(destinationDir, 'beecodeai')
  if (!existsSync(binary)) {
    throw new HostUpgradeError(
      'ExtractFailed',
      `platform package does not contain beecodeai: ${archivePath}`,
    )
  }
  return binary
}

// ─── 真实下载实现 ─────────────────────────────────────────────────

/**
 * 下载 url 到 destination，边下边算 sha256；HTTP 非 2xx 或响应体缺失即失败。
 * 返回 hex 摘要。临时文件由调用方在失败时清理。
 */
export async function downloadToFile(
  url: string,
  destination: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = 60_000,
): Promise<string> {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) {
    throw new HostUpgradeError('DownloadFailed', `download failed: HTTP ${response.status}`)
  }
  if (!response.body) {
    throw new HostUpgradeError('DownloadFailed', 'download failed: response has no body')
  }
  mkdirSync(dirname(destination), { recursive: true, mode: 0o755 })
  const hash = createHash('sha256')
  const handle = await open(destination, 'w', 0o644)
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      const buffer = Buffer.from(chunk)
      hash.update(buffer)
      await handle.write(buffer)
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}
