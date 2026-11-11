import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { getDeploymentDir, getEnvSuffixFor, macosServiceLabel } from '../env-config'
import { buildLaunchDaemonEnvironment, generateLaunchDaemonPlist } from './launch-daemon'
import { operationFailed } from './runtime'

/** 部署 system plist 路径。 */
export function macosPlistPath(deployment: string): string {
  return `/Library/LaunchDaemons/${macosServiceLabel(deployment)}.plist`
}

/** 部署二进制路径：<deploymentDir>/bin/beecodeai。 */
export function macosExecutablePath(deployment: string, home: string): string {
  return join(getDeploymentDir(deployment, home), 'bin', 'beecodeai')
}

/** 部署 owner 记录路径（root 写入，用于识别安装用户）。 */
export function macosInstallOwnerPath(deployment: string, home: string): string {
  return join(getDeploymentDir(deployment, home), 'install-owner')
}

/** 部署日志目录。 */
export function macosLogsDir(deployment: string, home: string): string {
  return join(getDeploymentDir(deployment, home), 'logs')
}

/** 部署日志文件名前缀。 */
export function macosLogName(deployment: string): string {
  return `beecodeai-daemon${getEnvSuffixFor(deployment)}`
}

/**
 * 移除 macOS quarantine 扩展属性（仅属性存在时）。下载/解压得到的自有副本带
 * com.apple.quarantine 时 Gatekeeper 会拦截 launchd 启动；安装期在落盘副本上清理。
 */
export function removeMacOSQuarantine(path: string): void {
  try {
    execFileSync('xattr', ['-p', 'com.apple.quarantine', path], { stdio: 'ignore' })
  } catch {
    return // 属性不存在 → 无需清理
  }
  execFileSync('xattr', ['-d', 'com.apple.quarantine', path], { stdio: 'ignore' })
}

/**
 * 本部署 system job 是否已加载。只取 `launchctl print` 的退出码，不转发输出：
 * 未加载时 launchctl 往 stderr 打 `Bad request.` + `Could not find service ...`，
 * 那是预期探测结果而不是错误。print 不需要 root，也不走 sudo（只读命令不该弹密码）。
 */
export function launchdJobLoaded(label: string): boolean {
  try {
    execFileSync('launchctl', ['print', `system/${label}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * 安装前同部署 scope 的 legacy 检测：旧用户 LaunchAgent（
 * `~/Library/LaunchAgents/<label>.plist`）存在、或 `gui/<uid>/<label>` 已加载即失败。
 * 只检测本部署 label，不检测其他部署，保证 v6/v7 互不误伤。
 */
export function assertNoLegacyMacOSInstallation(options: {
  deployment: string
  home: string
  isUserServiceLoaded(): boolean
}): void {
  const label = macosServiceLabel(options.deployment)
  if (existsSync(join(options.home, 'Library', 'LaunchAgents', `${label}.plist`))) {
    throw operationFailed(
      `existing macOS user LaunchAgent detected for ${label}; uninstall it before installing this deployment`,
    )
  }
  if (options.isUserServiceLoaded()) {
    throw operationFailed(
      `existing macOS user service detected for ${label}; uninstall it before installing this deployment`,
    )
  }
}

function withInstallGuidance(action: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(
    `无法${action} macOS daemon 服务：${detail}；请先执行 beecodeai daemon install`,
    { cause: error },
  )
}

export interface MacOSInstallTarget {
  home: string
  executablePath: string
  uid: number
  gid: number
  user: string
  group: string
  shell: string
}

export interface MacOSAccountRecord {
  user: string
  group: string
  uid: number
  gid: number
  home: string
  shell: string
}

/** 从 macOS 账号数据库读取用户/组/home/shell（id + dscl）。 */
export function readMacOSAccount(user: string): MacOSAccountRecord {
  const readId = (flag: string) => execFileSync('id', [flag, user], { encoding: 'utf8' }).trim()
  const details = execFileSync(
    'dscl',
    ['.', '-read', `/Users/${user}`, 'NFSHomeDirectory', 'UserShell'],
    { encoding: 'utf8' },
  )
  const value = (field: string) => {
    const match = new RegExp(`^${field}:\\s*(.+)$`, 'm').exec(details)
    if (!match?.[1]) throw operationFailed(`account database is missing ${field}`)
    return match[1].trim()
  }
  return {
    user,
    group: readId('-gn'),
    uid: Number(readId('-u')),
    gid: Number(readId('-g')),
    home: value('NFSHomeDirectory'),
    shell: value('UserShell'),
  }
}

function hasControlCharacters(value: string): boolean {
  return [...value].some(
    (character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f,
  )
}

export function resolveMacOSInstallTarget(
  env: NodeJS.ProcessEnv,
  readAccount: (user: string) => MacOSAccountRecord,
  existingOwner: string | undefined,
  deployment: string,
): MacOSInstallTarget {
  // 没有 SUDO_USER = 直接以 root 运行（安装器已放开 root），按 root 账户安装。
  // 有 SUDO_USER 时沿用原规则：按触发 sudo 的那个用户安装。
  const user = env.SUDO_USER?.trim() || 'root'
  if (hasControlCharacters(user))
    throw operationFailed('SUDO_USER cannot contain control characters')
  if (existingOwner && existingOwner !== user) {
    throw operationFailed(`existing macOS daemon installation belongs to ${existingOwner}`)
  }
  const account = readAccount(user)
  for (const value of [account.user, account.group, account.home, account.shell]) {
    if (hasControlCharacters(value))
      throw operationFailed('macOS account values cannot contain control characters')
  }
  if (account.user !== user) throw operationFailed('account database returned a different user')
  if (!Number.isSafeInteger(account.uid) || account.uid < 0) throw operationFailed('invalid uid')
  if (account.uid === 0 && account.user !== 'root') throw operationFailed('invalid uid')
  if (!Number.isSafeInteger(account.gid) || account.gid < 0) throw operationFailed('invalid gid')
  if (!isAbsolute(account.home)) throw operationFailed('invalid home')
  if (!isAbsolute(account.shell)) throw operationFailed('invalid shell')
  if (!account.group) throw operationFailed('invalid group')
  return { ...account, executablePath: macosExecutablePath(deployment, account.home) }
}

export interface MacOSDaemonServiceDependencies {
  ensureSignature(): Promise<void>
  readPlist?(): Promise<string | null>
  writePlist(content: string): Promise<void>
  restorePlist?(content: string | null): Promise<void>
  restoreConfiguration?(): Promise<void>
  runLaunchctl(args: string[]): Promise<void>
  removePlist(): Promise<void>
  readActive(): Promise<boolean>
  readHealth?(): Promise<boolean>
  readRegistered?(): Promise<boolean>
  wait?(milliseconds: number): Promise<void>
  waitAttempts?: number
  definitionExists?(): Promise<boolean>
  removeLegacyPlist?(): Promise<void>
  validateUninstall?(): Promise<void>
  removeInstallation?(): Promise<void>
  tailLogs(lines: string, follow: boolean): Promise<void>
}

export class MacOSDaemonService {
  private readonly domain: string
  private readonly label: string
  private readonly plistPath: string
  private readonly deployment: string
  private readonly port?: number

  constructor(
    private readonly target: MacOSInstallTarget,
    private readonly dependencies: MacOSDaemonServiceDependencies,
    deployment: string,
    port?: number,
  ) {
    this.domain = 'system'
    this.deployment = deployment
    this.port = port
    this.label = macosServiceLabel(deployment)
    this.plistPath = macosPlistPath(deployment)
  }

  async install(options: { start?: boolean } = {}): Promise<{ service: string; active: boolean }> {
    await this.dependencies.ensureSignature()
    const previousPlist = (await this.dependencies.readPlist?.()) ?? null
    const wasActive = await this.dependencies.readActive()
    await this.dependencies.writePlist(this.plist())
    try {
      if (options.start === false) {
        // --no-start：保留 plist + 持久 disable；start()/restart() 会 enable + bootstrap。
        if (wasActive) await this.bootout(this.domain, this.plistPath)
        await this.waitForStopped()
        await this.dependencies.runLaunchctl(['disable', `system/${this.label}`])
        return { service: this.label, active: false }
      }
      if (wasActive) await this.bootout(this.domain, this.plistPath)
      await this.waitForStopped()
      await this.dependencies.runLaunchctl(['enable', `system/${this.label}`])
      await this.dependencies.runLaunchctl(['bootstrap', this.domain, this.plistPath])
      await this.waitForReady()
    } catch (error) {
      return await this.rollbackInstall(
        previousPlist,
        wasActive,
        error,
        options.start === false ? '停止' : '启动',
      )
    }
    return { service: this.label, active: true }
  }

  /**
   * 安装失败回滚（失败终态不变量）：清掉新/失败 job，恢复旧 plist 与配置；旧 job 原本 active 且
   * 当前已不 active 时重新 enable+bootstrap（不等待 health）。回滚自身失败合并进 AggregateError。
   */
  private async rollbackInstall(
    previousPlist: string | null,
    wasActive: boolean,
    error: unknown,
    action: string,
  ): Promise<never> {
    const rollbackErrors: unknown[] = []
    try {
      await this.bootoutIfLoaded()
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError)
    }
    try {
      if (this.dependencies.restorePlist) await this.dependencies.restorePlist(previousPlist)
      else if (previousPlist === null) await this.dependencies.removePlist()
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError)
    }
    try {
      await this.dependencies.restoreConfiguration?.()
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError)
    }
    if (rollbackErrors.length === 0 && wasActive && previousPlist !== null) {
      try {
        // 上面的 bootoutIfLoaded 已确保旧 job 不 active（waitForStopped 收敛或抛错），
        // 因此直接重新加载；不再重复 readActive 判断（该分支在当前路径不可达）。
        await this.dependencies.runLaunchctl(['enable', `system/${this.label}`])
        await this.dependencies.runLaunchctl(['bootstrap', this.domain, this.plistPath])
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        `${error instanceof Error ? error.message : String(error)}; rollback failed: ${rollbackErrors
          .map((item) => (item instanceof Error ? item.message : String(item)))
          .join('; ')}`,
      )
    }
    throw withInstallGuidance(action, error)
  }

  async start(): Promise<{ service: string; active: true }> {
    try {
      await this.dependencies.runLaunchctl(['enable', `system/${this.label}`])
      if (!(await this.dependencies.readActive())) {
        await this.dependencies.runLaunchctl(['bootstrap', this.domain, this.plistPath])
      }
    } catch (error) {
      throw withInstallGuidance('启动', error)
    }
    await this.waitForReady()
    return { service: this.label, active: true }
  }

  async stop(): Promise<{ service: string; active: false }> {
    try {
      await this.bootoutIfLoaded()
    } catch (error) {
      throw withInstallGuidance('停止', error)
    }
    return { service: this.label, active: false }
  }

  async restart(): Promise<{ service: string; active: true }> {
    try {
      await this.dependencies.runLaunchctl(['enable', `system/${this.label}`])
      await this.restartLoadedDefinition()
    } catch (error) {
      throw withInstallGuidance('重启', error)
    }
    return { service: this.label, active: true }
  }

  async uninstall(): Promise<{ service: string; active: false }> {
    await this.dependencies.validateUninstall?.()
    await this.bootoutIfLoaded()
    // 清掉持久 disable 记录，避免同一 label 重装时 bootstrap 被拒。
    await this.dependencies.runLaunchctl(['enable', `system/${this.label}`])
    await this.dependencies.removePlist()
    await this.dependencies.removeLegacyPlist?.()
    await this.dependencies.removeInstallation?.()
    return { service: this.label, active: false }
  }

  async status(): Promise<{
    service: string
    mode: 'launch-daemon'
    domain: 'system'
    defined: boolean
    active: boolean
    health: boolean
    registered: boolean
  }> {
    return {
      service: this.label,
      mode: 'launch-daemon',
      domain: 'system',
      defined: (await this.dependencies.definitionExists?.()) ?? false,
      active: await this.dependencies.readActive(),
      health: (await this.dependencies.readHealth?.()) ?? false,
      registered: (await this.dependencies.readRegistered?.()) ?? false,
    }
  }

  async logs(lines: string, follow: boolean): Promise<void> {
    await this.dependencies.tailLogs(lines, follow)
  }

  private async restartLoadedDefinition(): Promise<void> {
    await this.bootoutIfLoaded()
    await this.dependencies.runLaunchctl(['bootstrap', this.domain, this.plistPath])
    await this.waitForReady()
  }

  private async bootoutIfLoaded(): Promise<void> {
    if (await this.dependencies.readActive()) {
      await this.bootout(this.domain, this.plistPath)
    }
    await this.waitForStopped()
  }

  private async bootout(domain: string, plistPath: string): Promise<void> {
    await this.dependencies.runLaunchctl(['bootout', domain, plistPath])
  }

  private async waitForReady(): Promise<void> {
    const attempts = this.dependencies.waitAttempts ?? 300
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const active = await this.dependencies.readActive()
      const healthy =
        active && (this.dependencies.readHealth ? await this.dependencies.readHealth() : true)
      const registered =
        healthy && this.dependencies.readRegistered
          ? await this.dependencies.readRegistered()
          : healthy
      if (active && healthy && registered) return
      await (this.dependencies.wait ?? defaultWait)(100)
    }
    throw operationFailed(
      'macOS daemon did not start, become healthy, and register within 30 seconds',
    )
  }

  private async waitForStopped(): Promise<void> {
    const attempts = this.dependencies.waitAttempts ?? 300
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const active = await this.dependencies.readActive()
      const healthy = this.dependencies.readHealth ? await this.dependencies.readHealth() : false
      if (!active && !healthy) return
      await (this.dependencies.wait ?? defaultWait)(100)
    }
    throw operationFailed('macOS daemon did not stop within 30 seconds')
  }

  private plist(): string {
    const logsDir = macosLogsDir(this.deployment, this.target.home)
    const logName = macosLogName(this.deployment)
    return generateLaunchDaemonPlist({
      label: this.label,
      cwd: getDeploymentDir(this.deployment, this.target.home),
      home: this.target.home,
      executablePath: this.target.executablePath,
      user: this.target.user,
      group: this.target.group,
      stdoutPath: join(logsDir, `${logName}.out.log`),
      stderrPath: join(logsDir, `${logName}.err.log`),
      environment: buildLaunchDaemonEnvironment(
        process.env,
        this.target.home,
        this.deployment,
        { user: this.target.user, shell: this.target.shell },
        this.port,
      ),
    })
  }
}

function defaultWait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
