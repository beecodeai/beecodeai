/**
 * host 升级引擎（§4.7 步骤 5）—— 一次 host run 内的下载/校验/替换/服务定义/重启/健康门禁/回滚。
 *
 * 设计要点：
 * - host 不写任何 JSON 状态（C3）：`<binary>.bak` 的存在即"有一次未提交的升级"。
 * - 候选二进制始终以安装用户身份运行（--version / daemon inspect），不把 root 交给候选程序。
 * - 服务定义写回前保留安装期显式 override（--port 写入的 Environment=BEECODEAI_PORT，
 *   以及 env 派生的 CPUQuota/MemoryHigh/MemoryMax/IOWeight），避免升级静默改回随机端口/默认资源档。
 * - 所有失败收敛为有界错误并尽力回滚；回滚失败在报告中显式标记。
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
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
 * generateServiceFile 会依据安装期环境变量把显式值写进 unit。host 的 systemd unit
 * 不携带这些 env（generateHostServiceFile 只写 ExecStart），因此候选二进制在 host
 * 环境里 inspect 出来的 content 会退回默认值。下面这些前缀的行在旧定义里存在时，
 * 一律以旧定义的值为准（A5/D）：
 * - Environment=BEECODEAI_PORT  ← daemon install --port
 * - CPUQuota / MemoryHigh / MemoryMax ← BEECODEAI_DAEMON_*_PERCENT
 * - IOWeight ← BEECODEAI_DAEMON_IO_WEIGHT
 */
const INSTALL_OVERRIDE_PREFIXES = [
  'Environment=BEECODEAI_PORT=',
  'CPUQuota=',
  'MemoryHigh=',
  'MemoryMax=',
  'IOWeight=',
] as const

const PORT_PREFIX = 'Environment=BEECODEAI_PORT='

function firstLineWithPrefix(content: string, prefix: string): string | null {
  for (const line of content.split('\n')) {
    if (line.startsWith(prefix)) return line
  }
  return null
}

/** 把旧服务定义里的安装期显式 override 合并进候选定义（旧值优先，缺失则保持候选默认）。 */
export function mergeInstallTimeOverrides(
  existingContent: string | null,
  generatedContent: string,
): string {
  if (!existingContent) return generatedContent
  const lines = generatedContent.split('\n')
  for (const prefix of INSTALL_OVERRIDE_PREFIXES) {
    const existingLine = firstLineWithPrefix(existingContent, prefix)
    if (!existingLine) continue
    const index = lines.findIndex((line) => line.startsWith(prefix))
    if (index >= 0) {
      lines[index] = existingLine
      continue
    }
    if (prefix !== PORT_PREFIX) continue
    // 候选定义没有端口行（inspect 不带 --port），按生成器顺序插回 IDLE 行之前。
    const idleIndex = lines.findIndex((line) =>
      line.startsWith('Environment=BEECODEAI_IDLE_TIMEOUT_MS='),
    )
    const anchor =
      idleIndex >= 0
        ? idleIndex
        : lines.findIndex((line) => line.startsWith('Environment=BEECODEAI_ENV=')) + 1
    lines.splice(anchor, 0, existingLine)
  }
  return lines.join('\n')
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
  /** 以安装用户身份运行候选二进制 --version，返回构建号文本。 */
  runVersion(executable: string): Promise<string>
  /** 以安装用户身份运行候选二进制 daemon inspect --data-root <root> --json，返回解析后的 JSON。 */
  runInspect(executable: string, dataRoot: string): Promise<unknown>
  /** 写定义后 reload（Linux: systemctl daemon-reload）。 */
  reloadService(): Promise<void>
  /** 重启本部署 daemon 服务。 */
  restartService(): Promise<void>
  probeHealth(): Promise<HostHealthSnapshot>
  /** 本部署服务定义的应写路径；null = 该平台不支持升级（T6 仅 Linux）。 */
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

  async apply(plan: HostSyncInstallPlan): Promise<HostUpgradeOutcome> {
    const steps: string[] = []
    const log = (line: string): void => {
      steps.push(line)
      this.deps.log(line)
    }
    let temporaryDownload: string | null = null
    let backupCreated = false
    try {
      const binDir = dirname(this.options.binaryPath)
      mkdirSync(binDir, { recursive: true, mode: 0o755 })
      temporaryDownload = join(binDir, `${DOWNLOAD_TEMP_PREFIX}${randomUUID()}.tmp`)
      log(`downloading ${plan.url}`)
      const sha256 = await this.deps.download(plan.url, temporaryDownload)
      if (sha256 !== plan.sha256) {
        throw new HostUpgradeError(
          'ChecksumMismatch',
          `downloaded sha256 ${sha256} does not match target ${plan.sha256}`,
        )
      }
      log('download checksum verified')

      const version = (await this.deps.runVersion(temporaryDownload)).trim()
      if (version !== plan.buildId) {
        throw new HostUpgradeError(
          'VersionMismatch',
          `candidate --version "${version}" does not match target ${plan.buildId}`,
        )
      }
      log(`candidate --version ${version}`)

      const binaryMode = statModeOrNull(this.options.binaryPath) ?? 0o755
      chmodSync(temporaryDownload, binaryMode)
      chownIfPrivileged(temporaryDownload, this.options.account.uid, this.options.account.gid)

      this.createBinaryBackup(binaryMode)
      backupCreated = true
      log('created uncommitted .bak')

      renameSync(temporaryDownload, this.options.binaryPath)
      temporaryDownload = null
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
      log('upgrade committed')
      return { ok: true, buildId: plan.buildId, steps }
    } catch (error) {
      rmSync(temporaryDownload ?? '', { force: true })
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
