import { chownSync, mkdirSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { DEPLOY_ENV, getEnvSuffixFor } from '../env-config'
import { buildLaunchDaemonEnvironment, generateLaunchDaemonPlist } from './launch-daemon'

export const MACOS_SERVICE_LABEL = `com.beecodeai.daemon.${DEPLOY_ENV}`
export const MACOS_CANONICAL_EXECUTABLE = `/usr/local/libexec/beecodeai-${DEPLOY_ENV}/beecodeai`
export const MACOS_SYSTEM_CLI = '/usr/local/bin/beecodeai'
export const MACOS_INSTALL_OWNER_PATH = `/usr/local/libexec/beecodeai-${DEPLOY_ENV}/install-owner`
export const MACOS_SYSTEM_PLIST = `/Library/LaunchDaemons/${MACOS_SERVICE_LABEL}.plist`
const LOG_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`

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

function hasControlCharacters(value: string): boolean {
  return [...value].some(
    (character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f,
  )
}

export function resolveMacOSInstallTarget(
  env: NodeJS.ProcessEnv,
  readAccount: (user: string) => MacOSAccountRecord,
  existingOwner?: string,
): MacOSInstallTarget {
  const user = env.SUDO_USER?.trim()
  if (!user || user === 'root') throw new Error('SUDO_USER must identify the non-root install user')
  if (hasControlCharacters(user)) throw new Error('SUDO_USER cannot contain control characters')
  if (existingOwner && existingOwner !== user) {
    throw new Error(`existing macOS daemon installation belongs to ${existingOwner}`)
  }
  const account = readAccount(user)
  for (const value of [account.user, account.group, account.home, account.shell]) {
    if (hasControlCharacters(value))
      throw new Error('macOS account values cannot contain control characters')
  }
  if (account.user !== user) throw new Error('account database returned a different user')
  if (!Number.isSafeInteger(account.uid) || account.uid <= 0) throw new Error('invalid uid')
  if (!Number.isSafeInteger(account.gid) || account.gid < 0) throw new Error('invalid gid')
  if (!isAbsolute(account.home)) throw new Error('invalid home')
  if (!isAbsolute(account.shell)) throw new Error('invalid shell')
  if (!account.group) throw new Error('invalid group')
  return { ...account, executablePath: MACOS_CANONICAL_EXECUTABLE }
}

export async function resolveMacOSDataRoot(
  env: NodeJS.ProcessEnv,
  target: Pick<MacOSInstallTarget, 'home'>,
  isSymbolicLink: (path: string) => Promise<boolean>,
): Promise<string> {
  const configured = env.BEECODEAI_DIR
  if (!configured) return join(target.home, `.beecodeai-${DEPLOY_ENV}`)
  if (!isAbsolute(configured)) throw new Error('BEECODEAI_DIR must be an absolute path')
  if (hasControlCharacters(configured)) {
    throw new Error('BEECODEAI_DIR cannot contain control characters')
  }
  if (await isSymbolicLink(configured)) {
    throw new Error('BEECODEAI_DIR must not be a symbolic link')
  }
  return configured
}

export function prepareMacOSUserDirectory(
  path: string,
  uid: number,
  gid: number,
  setOwner: (path: string, uid: number, gid: number) => void = chownSync,
): void {
  const created = mkdirSync(path, { recursive: true, mode: 0o700 })
  if (created === undefined) return
  let current = created
  setOwner(current, uid, gid)
  for (const segment of relative(created, path).split('/').filter(Boolean)) {
    current = join(current, segment)
    setOwner(current, uid, gid)
  }
}

export interface MacOSDaemonServiceDependencies {
  ensureSignature(): Promise<void>
  readPlist?(): Promise<string | null>
  writePlist(content: string): Promise<void>
  restorePlist?(content: string | null): Promise<void>
  runLaunchctl(args: string[]): Promise<void>
  removePlist(): Promise<void>
  readActive(): Promise<boolean>
  readHealth?(): Promise<boolean>
  readRegistered?(): Promise<boolean>
  wait?(milliseconds: number): Promise<void>
  waitAttempts?: number
  definitionExists?(): Promise<boolean>
  readLegacyActive?(): Promise<boolean>
  removeLegacyPlist?(): Promise<void>
  removeInstallation?(): Promise<void>
  tailLogs(lines: string, follow: boolean): Promise<void>
}

export class MacOSDaemonService {
  private readonly domain: string
  private readonly plistPath: string
  private readonly legacyDomain: string
  private readonly legacyPlistPath: string

  constructor(
    private readonly target: MacOSInstallTarget,
    private readonly dependencies: MacOSDaemonServiceDependencies,
  ) {
    this.domain = 'system'
    this.plistPath = MACOS_SYSTEM_PLIST
    this.legacyDomain = `gui/${target.uid}`
    this.legacyPlistPath = join(
      target.home,
      'Library',
      'LaunchAgents',
      `${MACOS_SERVICE_LABEL}.plist`,
    )
  }

  async install(options: { start?: boolean } = {}): Promise<{ service: string; active: boolean }> {
    await this.dependencies.ensureSignature()
    const previousPlist = (await this.dependencies.readPlist?.()) ?? null
    const wasActive = await this.dependencies.readActive()
    const legacyWasActive = (await this.dependencies.readLegacyActive?.()) ?? false
    if (options.start === false) {
      if (wasActive) await this.bootout(this.domain, this.plistPath)
      if (legacyWasActive) await this.bootout(this.legacyDomain, this.legacyPlistPath)
      await this.waitForStopped()
      await this.dependencies.removePlist()
      await this.dependencies.removeLegacyPlist?.()
      return { service: MACOS_SERVICE_LABEL, active: false }
    }
    await this.dependencies.writePlist(this.plist())
    if (previousPlist !== null && !wasActive && !legacyWasActive) {
      return { service: MACOS_SERVICE_LABEL, active: false }
    }
    try {
      if (wasActive) await this.bootout(this.domain, this.plistPath)
      if (legacyWasActive) await this.bootout(this.legacyDomain, this.legacyPlistPath)
      await this.waitForStopped()
      await this.dependencies.runLaunchctl(['bootstrap', this.domain, this.plistPath])
      await this.waitForReady()
      await this.dependencies.removeLegacyPlist?.()
    } catch (error) {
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
        if (legacyWasActive) {
          await this.dependencies.runLaunchctl([
            'bootstrap',
            this.legacyDomain,
            this.legacyPlistPath,
          ])
        } else if (wasActive && previousPlist !== null) {
          await this.dependencies.runLaunchctl(['bootstrap', this.domain, this.plistPath])
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          `${error instanceof Error ? error.message : String(error)}; rollback failed: ${rollbackErrors
            .map((item) => (item instanceof Error ? item.message : String(item)))
            .join('; ')}`,
        )
      }
      throw withInstallGuidance('启动', error)
    }
    return { service: MACOS_SERVICE_LABEL, active: true }
  }

  async start(): Promise<{ service: string; active: true }> {
    if (!(await this.dependencies.readActive())) {
      try {
        await this.dependencies.runLaunchctl(['bootstrap', this.domain, this.plistPath])
      } catch (error) {
        throw withInstallGuidance('启动', error)
      }
    }
    await this.waitForReady()
    return { service: MACOS_SERVICE_LABEL, active: true }
  }

  async stop(): Promise<{ service: string; active: false }> {
    try {
      await this.bootoutIfLoaded()
    } catch (error) {
      throw withInstallGuidance('停止', error)
    }
    return { service: MACOS_SERVICE_LABEL, active: false }
  }

  async restart(): Promise<{ service: string; active: true }> {
    try {
      await this.restartLoadedDefinition()
    } catch (error) {
      throw withInstallGuidance('重启', error)
    }
    return { service: MACOS_SERVICE_LABEL, active: true }
  }

  async uninstall(): Promise<{ service: string; active: false }> {
    await this.bootoutIfLoaded()
    await this.dependencies.removePlist()
    await this.dependencies.removeLegacyPlist?.()
    await this.dependencies.removeInstallation?.()
    return { service: MACOS_SERVICE_LABEL, active: false }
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
      service: MACOS_SERVICE_LABEL,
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
    throw new Error('macOS daemon did not start, become healthy, and register within 30 seconds')
  }

  private async waitForStopped(): Promise<void> {
    const attempts = this.dependencies.waitAttempts ?? 300
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const active = await this.dependencies.readActive()
      const healthy = this.dependencies.readHealth ? await this.dependencies.readHealth() : false
      if (!active && !healthy) return
      await (this.dependencies.wait ?? defaultWait)(100)
    }
    throw new Error('macOS daemon did not stop within 30 seconds')
  }

  private plist(): string {
    return generateLaunchDaemonPlist({
      label: MACOS_SERVICE_LABEL,
      cwd: this.target.home,
      home: this.target.home,
      executablePath: this.target.executablePath,
      user: this.target.user,
      group: this.target.group,
      stdoutPath: join(this.target.home, 'Library', 'Logs', `${LOG_NAME}.out.log`),
      stderrPath: join(this.target.home, 'Library', 'Logs', `${LOG_NAME}.err.log`),
      environment: buildLaunchDaemonEnvironment(process.env, this.target.home, DEPLOY_ENV, {
        user: this.target.user,
        shell: this.target.shell,
      }),
    })
  }
}

function defaultWait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
