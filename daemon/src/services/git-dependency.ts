/**
 * Windows Git for Windows dependency: probe, install, upgrade.
 *
 * The daemon owns the managed copy at ~/.local/git. Probes and Git operations
 * use the same login environment as workers, so "ready" means the engines can
 * actually run git, not merely that a bash.exe file exists.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { getBeecodeaiDir } from '../env-config'
import { RpcError } from '../rpc'
import { getRuntimeManager } from '../runtime/manager'
import { runtimeWorkerRegistry } from '../runtime/worker/runtime-worker-registry'
import { clearLoginEnvironmentCache, getLoginEnvironment } from './login-shell'

export const GIT_DEPENDENCY_ID = 'git-for-windows' as const
export type GitDependencyId = typeof GIT_DEPENDENCY_ID

/** Engines verified to have no shell fallback when Git Bash is missing. */
export const GIT_BASH_REQUIRED_RUNTIME_TYPES = ['pi', 'kimicode'] as const
export type GitBashRequiredRuntimeType = (typeof GIT_BASH_REQUIRED_RUNTIME_TYPES)[number]

export type GitDependencyStatus = 'ready' | 'missing' | 'installing' | 'error'
export type GitDependencyInstallPhase = 'queued' | 'preparing' | 'installing' | 'verifying'
export type GitDependencyErrorCode =
  | 'download_failed'
  | 'package_invalid'
  | 'extract_failed'
  | 'verify_failed'
  | 'replace_failed'

export interface SystemDependencyInfo {
  id: GitDependencyId
  status: GitDependencyStatus
  installable: boolean
  version?: string
  latestVersion?: string
  updateAvailable?: boolean
  installPhase?: GitDependencyInstallPhase
  installElapsedMs?: number
  error?: string
  errorCode?: GitDependencyErrorCode
  errorDetail?: string
}

export interface GitProbe {
  version: string
  bashPath: string
}

export interface GitDependencyDependencies {
  platform: NodeJS.Platform
  arch: string
  homeDir: string
  now(): number
  getEnvironment(): Promise<Readonly<Record<string, string>>>
  probeBash(bashPath: string, env: Readonly<Record<string, string>>): Promise<string | undefined>
  probeGit(env: Readonly<Record<string, string>>): Promise<string | undefined>
  fetchText(url: string, timeoutMs: number): Promise<string>
  download(url: string, target: string, timeoutMs: number): Promise<void>
  verifyAuthenticode(file: string): Promise<boolean>
  extract(file: string, targetDir: string): Promise<void>
  hasActiveWorkers(): boolean
  clearEnvironment(): void
  onInstalled(): void
}

interface InternalState {
  installing: boolean
  phase?: GitDependencyInstallPhase
  startedAt?: number
  error?: string
  errorCode?: GitDependencyErrorCode
  errorDetail?: string
}

interface LatestCache {
  at: number
  version?: string
}

const GIT_FOR_WINDOWS_INDEX_URL = 'https://registry.npmmirror.com/-/binary/git-for-windows/'
const LATEST_TTL_MS = 10 * 60 * 1000
const LATEST_FAILURE_TTL_MS = 60 * 1000
const PROBE_TTL_MS = 30_000
const DIRECTORY_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000
const PROBE_TIMEOUT_MS = 5_000

interface GitVersion {
  parts: number[]
}

function parseGitVersion(value: string | undefined): GitVersion | undefined {
  if (!value) return undefined
  const match = /(?:git version\s+)?v?(\d+)\.(\d+)\.(\d+)\.windows\.(\d+)/i.exec(value)
  if (!match) return undefined
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] }
}

function compareGitVersions(a: string, b: string): number {
  const left = parseGitVersion(a)?.parts
  const right = parseGitVersion(b)?.parts
  if (!left || !right) return 0
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function gitVersionFromOutput(output: string): string | undefined {
  return /git version\s+(\S+)/i.exec(output)?.[1]
}

function withPath(env: Readonly<Record<string, string>>, dirs: string[]): Record<string, string> {
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
  const existing = (env[pathKey] ?? '').split(delimiter).filter(Boolean)
  return { ...env, [pathKey]: [...new Set([...dirs, ...existing])].join(delimiter) }
}

function envValue(env: Readonly<Record<string, string>>, key: string): string | undefined {
  const actual = Object.keys(env).find((candidate) => candidate.toLowerCase() === key.toLowerCase())
  return actual ? env[actual] : undefined
}

function isWslBashPath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').toLowerCase()
  return (
    /\/windows\/system32\/bash\.exe$/.test(normalized) ||
    /\/windows\/sysnative\/bash\.exe$/.test(normalized) ||
    normalized.includes('/windowsapps/')
  )
}

function uniqueExisting(paths: string[]): string[] {
  return [...new Set(paths.filter((path) => existsSync(path)))]
}

function errorText(code: GitDependencyErrorCode): string {
  switch (code) {
    case 'download_failed':
      return '下载失败，请检查网络或代理后重试'
    case 'package_invalid':
      return '安装包校验失败，请重试'
    case 'extract_failed':
      return '解压失败，请重试'
    case 'verify_failed':
      return '安装后无法运行，请重试'
    case 'replace_failed':
      return '更新失败，旧版本仍可用，请重试'
  }
}

export class GitDependencyInstallError extends Error {
  constructor(
    readonly code: GitDependencyErrorCode,
    message: string,
    readonly detail?: string,
  ) {
    super(message)
    this.name = 'GitDependencyInstallError'
  }
}

export class GitDependency {
  private state: InternalState = { installing: false }
  private probeCache: { at: number; value?: GitProbe } | undefined
  private latestCache: LatestCache | undefined
  private installPromise: Promise<void> | undefined

  constructor(private readonly dependencies: GitDependencyDependencies) {}

  isInstallable(): boolean {
    return this.dependencies.platform === 'win32' && this.dependencies.arch === 'x64'
  }

  async getInfo(
    options: { checkLatest?: boolean; latestTimeoutMs?: number } = {},
  ): Promise<SystemDependencyInfo> {
    if (this.state.installing) {
      return {
        id: GIT_DEPENDENCY_ID,
        status: 'installing',
        installable: this.isInstallable(),
        ...(this.state.phase ? { installPhase: this.state.phase } : {}),
        ...(this.state.startedAt !== undefined
          ? { installElapsedMs: Math.max(0, this.dependencies.now() - this.state.startedAt) }
          : {}),
      }
    }
    if (this.state.error) {
      return {
        id: GIT_DEPENDENCY_ID,
        status: 'error',
        installable: this.isInstallable(),
        ...(this.state.errorCode ? { errorCode: this.state.errorCode } : {}),
        error: this.state.error,
        ...(this.state.errorDetail ? { errorDetail: this.state.errorDetail } : {}),
      }
    }

    const probe = await this.probe()
    if (!probe) {
      return {
        id: GIT_DEPENDENCY_ID,
        status: 'missing',
        installable: this.isInstallable(),
      }
    }

    const latestVersion = options.checkLatest
      ? await this.latestVersion(options.latestTimeoutMs ?? 2_000)
      : undefined
    return {
      id: GIT_DEPENDENCY_ID,
      status: 'ready',
      installable: this.isInstallable(),
      version: probe.version,
      ...(latestVersion ? { latestVersion: latestVersion.replace(/^v/, '') } : {}),
      ...(latestVersion && compareGitVersions(probe.version, latestVersion) < 0
        ? { updateAvailable: true }
        : {}),
    }
  }

  async resolveBashPath(): Promise<string | undefined> {
    return (await this.probe())?.bashPath
  }

  async install(): Promise<{ installing: boolean }> {
    if (!this.isInstallable()) {
      throw new RpcError('DependencyUnsupported', '当前系统暂不支持自动安装 Git for Windows')
    }
    if (this.state.installing) return { installing: true }

    const target = this.managedGitDir()
    const targetExists = existsSync(target)
    if (targetExists && this.dependencies.hasActiveWorkers()) {
      throw new RpcError(
        'SessionsRunning',
        '有编程引擎会话正在运行，请先结束会话后再升级 Git for Windows',
      )
    }

    this.state = {
      installing: true,
      phase: 'queued',
      startedAt: this.dependencies.now(),
    }
    this.probeCache = undefined
    this.installPromise = this.performInstall()
      .then(() => {
        this.dependencies.clearEnvironment()
        this.dependencies.onInstalled()
        this.probeCache = undefined
        this.latestCache = undefined
        this.state = { installing: false }
      })
      .catch((error: unknown) => {
        const code =
          error instanceof GitDependencyInstallError ? error.code : ('download_failed' as const)
        this.state = {
          installing: false,
          error: error instanceof GitDependencyInstallError ? error.message : errorText(code),
          errorCode: code,
          errorDetail:
            error instanceof GitDependencyInstallError
              ? (error.detail ?? error.message)
              : error instanceof Error
                ? error.message
                : String(error),
        }
        this.probeCache = undefined
      })
      .finally(() => {
        this.installPromise = undefined
      })
    void this.installPromise

    return { installing: true }
  }

  clear(): void {
    this.state = { installing: false }
    this.probeCache = undefined
    this.latestCache = undefined
  }

  private managedGitDir(): string {
    return join(this.dependencies.homeDir, '.local', 'git')
  }

  private async probe(): Promise<GitProbe | undefined> {
    const now = this.dependencies.now()
    if (this.probeCache && now - this.probeCache.at < PROBE_TTL_MS) return this.probeCache.value

    const env = await this.dependencies.getEnvironment()
    const candidates = this.bashCandidates(env)
    let value: GitProbe | undefined
    for (const bashPath of candidates) {
      const bashVersion = await this.safeProbe(() => this.dependencies.probeBash(bashPath, env))
      if (!bashVersion) continue
      const gitVersion = await this.safeProbe(() => this.dependencies.probeGit(env))
      if (!gitVersion) continue
      value = { version: gitVersion, bashPath }
      break
    }
    this.probeCache = { at: now, value }
    return value
  }

  private bashCandidates(env: Readonly<Record<string, string>>): string[] {
    const candidates = [join(this.dependencies.homeDir, '.local', 'git', 'bin', 'bash.exe')]
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
      const root = envValue(env, key)
      if (root) candidates.push(join(root, 'Git', 'bin', 'bash.exe'))
    }
    const path = envValue(env, 'PATH') ?? ''
    for (const dir of path.split(delimiter).filter(Boolean)) candidates.push(join(dir, 'bash.exe'))
    return uniqueExisting(candidates).filter((path) => !isWslBashPath(path))
  }

  private async safeProbe(fn: () => Promise<string | undefined>): Promise<string | undefined> {
    try {
      return await fn()
    } catch {
      return undefined
    }
  }

  private async latestVersion(timeoutMs = DIRECTORY_TIMEOUT_MS): Promise<string | undefined> {
    const now = this.dependencies.now()
    const cached = this.latestCache
    if (cached) {
      const ttl = cached.version ? LATEST_TTL_MS : LATEST_FAILURE_TTL_MS
      if (now - cached.at < ttl) return cached.version
    }
    let version: string | undefined
    try {
      const index = await this.dependencies.fetchText(GIT_FOR_WINDOWS_INDEX_URL, timeoutMs)
      version = pickLatestVersion(index)
    } catch {
      version = undefined
    }
    this.latestCache = { at: now, version }
    return version
  }

  private async performInstall(): Promise<void> {
    const target = this.managedGitDir()
    const tempRoot = join(this.dependencies.homeDir, '.local', `.git-install-${randomUUID()}`)
    const assetPath = join(tempRoot, 'PortableGit.exe')

    try {
      this.setPhase('preparing')
      await mkdir(tempRoot, { recursive: true })
      // A startup probe may have cached a transient network failure; installation
      // must always fetch the current directory instead of reusing that cache.
      this.latestCache = undefined
      const latest = await this.latestVersion()
      if (!latest) {
        throw new GitDependencyInstallError(
          'download_failed',
          '无法获取 Git for Windows 最新版本，请检查网络或代理后重试',
        )
      }
      const asset = await this.resolveAsset(latest)
      try {
        await this.dependencies.download(asset, assetPath, DOWNLOAD_TIMEOUT_MS)
      } catch (error) {
        throw new GitDependencyInstallError(
          'download_failed',
          errorText('download_failed'),
          error instanceof Error ? error.message : String(error),
        )
      }

      const valid = await this.dependencies.verifyAuthenticode(assetPath).catch(() => false)
      if (!valid) {
        throw new GitDependencyInstallError(
          'package_invalid',
          errorText('package_invalid'),
          'Authenticode 签名不是 Valid',
        )
      }

      this.setPhase('installing')
      const extractDir = join(tempRoot, 'extract')
      await mkdir(extractDir, { recursive: true })
      try {
        await this.dependencies.extract(assetPath, extractDir)
      } catch (error) {
        throw new GitDependencyInstallError(
          'extract_failed',
          errorText('extract_failed'),
          error instanceof Error ? error.message : String(error),
        )
      }

      const extractedGitRoot = findExtractedGitRoot(extractDir)
      if (!extractedGitRoot) {
        throw new GitDependencyInstallError(
          'extract_failed',
          errorText('extract_failed'),
          '解压后未找到 bin/bash.exe',
        )
      }

      this.setPhase('verifying')
      const verifyEnv = withPath(await this.dependencies.getEnvironment(), [
        join(extractedGitRoot, 'cmd'),
        join(extractedGitRoot, 'bin'),
      ])
      const [bashVersion, gitVersion] = await Promise.all([
        this.safeProbe(() =>
          this.dependencies.probeBash(join(extractedGitRoot, 'bin', 'bash.exe'), verifyEnv),
        ),
        this.safeProbe(() => this.dependencies.probeGit(verifyEnv)),
      ])
      if (!bashVersion || !gitVersion) {
        throw new GitDependencyInstallError(
          'verify_failed',
          errorText('verify_failed'),
          [
            bashVersion ? `bash: ${bashVersion}` : 'bash: 未返回 git version',
            gitVersion ? `git: ${gitVersion}` : 'git: 登录环境未找到 git',
          ].join('\n'),
        )
      }

      try {
        await this.replaceManagedDir(extractedGitRoot, target)
      } catch (error) {
        throw new GitDependencyInstallError(
          'replace_failed',
          errorText('replace_failed'),
          error instanceof Error ? error.message : String(error),
        )
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private setPhase(phase: GitDependencyInstallPhase): void {
    if (!this.state.installing) return
    this.state = { ...this.state, phase }
  }

  private async resolveAsset(version: string): Promise<string> {
    const base = `${GIT_FOR_WINDOWS_INDEX_URL}${version}/`
    let index: string
    try {
      index = await this.dependencies.fetchText(base, DIRECTORY_TIMEOUT_MS)
    } catch (error) {
      throw new GitDependencyInstallError(
        'download_failed',
        errorText('download_failed'),
        error instanceof Error ? error.message : String(error),
      )
    }
    const asset = pickPortableGitAsset(index)
    if (!asset) {
      throw new GitDependencyInstallError(
        'download_failed',
        errorText('download_failed'),
        '目录中未找到 PortableGit-*-64-bit.7z.exe',
      )
    }
    return `${base}${asset}`
  }

  private async replaceManagedDir(source: string, target: string): Promise<void> {
    const previous = `${target}.previous-${this.dependencies.now()}`
    const hadTarget = existsSync(target)
    if (hadTarget) await renameWithRetry(target, previous)
    try {
      await renameWithRetry(source, target)
    } catch (error) {
      if (hadTarget) {
        await renameWithRetry(previous, target).catch(() => undefined)
      }
      throw error
    }
    if (hadTarget) await rm(previous, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
  throw lastError
}

function pickLatestVersion(index: string): string | undefined {
  const entries = parseDirectoryIndex(index)
  const versions = entries
    .map((entry) => entry.name.replace(/\/$/, ''))
    .filter((name) => /^v\d+\.\d+\.\d+\.windows\.\d+$/.test(name))
  versions.sort((a, b) => compareGitVersions(a, b))
  return versions.at(-1)
}

function pickPortableGitAsset(index: string): string | undefined {
  return parseDirectoryIndex(index)
    .map((entry) => entry.name)
    .find((name) => /^PortableGit-.*-64-bit\.7z\.exe$/.test(name))
}

function parseDirectoryIndex(index: string): Array<{ name: string }> {
  const parsed = JSON.parse(index) as unknown
  if (!Array.isArray(parsed)) return []
  return parsed.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return []
    const name = (entry as { name?: unknown }).name
    return typeof name === 'string' ? [{ name }] : []
  })
}

function findExtractedGitRoot(root: string): string | undefined {
  if (existsSync(join(root, 'bin', 'bash.exe'))) return root
  if (!existsSync(root)) return undefined
  for (const entry of requireDirectory(root)) {
    const candidate = join(root, entry)
    if (existsSync(join(candidate, 'bin', 'bash.exe'))) return candidate
  }
  return undefined
}

function requireDirectory(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value
}

/**
 * Merge shellPath into a task-private PI agent settings file (provider mode only).
 *
 * Android 内置 bash 在 $PREFIX/bin/bash，并追加 grep/find/ls 工具；Windows 用 Git Bash。
 * 其它平台没有需要注入的 shell。
 */
export async function ensurePiShellPath(piAgentDir: string): Promise<void> {
  let bashPath: string | null = null
  if (process.platform === 'android') {
    const prefix = process.env.PREFIX
    bashPath = prefix ? join(prefix, 'bin', 'bash') : null
  } else if (process.platform === 'win32') {
    bashPath = (await getGitDependency().resolveBashPath()) ?? null
  }
  if (!bashPath || !existsSync(bashPath)) return
  const file = join(piAgentDir, 'settings.json')
  let settings: Record<string, unknown> = {}
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(stripBom(await readFile(file, 'utf8'))) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        settings = parsed as Record<string, unknown>
      }
    } catch {
      // Keep an unparseable user settings file untouched instead of clobbering it.
      return
    }
  }
  // Windows 保留用户已配置且可用的 shell；Android 的 PREFIX 由安装目录决定，必须覆盖。
  if (
    process.platform === 'win32' &&
    typeof settings.shellPath === 'string' &&
    existsSync(settings.shellPath)
  )
    return
  settings.shellPath = bashPath
  if (process.platform === 'android') {
    const tools = Array.isArray(settings.defaultTools)
      ? settings.defaultTools.filter((tool): tool is string => typeof tool === 'string')
      : []
    for (const name of ['grep', 'find', 'ls']) {
      if (!tools.includes(name) && !tools.includes(`+${name}`)) tools.push(`+${name}`)
    }
    settings.defaultTools = tools
  }
  await mkdir(piAgentDir, { recursive: true })
  await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
}

export function isGitBashRequiredRuntime(type: string): type is GitBashRequiredRuntimeType {
  return (GIT_BASH_REQUIRED_RUNTIME_TYPES as readonly string[]).includes(type)
}

export async function assertGitDependencyReady(
  runtimeType: string,
  options: {
    platform?: NodeJS.Platform
    dependency?: Pick<GitDependency, 'getInfo'>
  } = {},
): Promise<void> {
  if (
    (options.platform ?? process.platform) !== 'win32' ||
    !isGitBashRequiredRuntime(runtimeType)
  ) {
    return
  }
  const info = await (options.dependency ?? getGitDependency()).getInfo()
  if (info.status === 'ready') return
  if (info.status === 'installing') {
    throw new Error('Git for Windows 正在更新，请稍后重试')
  }
  if (info.status === 'error') {
    throw new Error('Git for Windows 安装失败，请到电脑页重试')
  }
  throw new Error('需要 Git for Windows，请到电脑页安装')
}

let instance: GitDependency | undefined

export function getGitDependency(): GitDependency {
  instance ??= createDefaultGitDependency()
  return instance
}

export function setGitDependency(value: GitDependency | undefined): void {
  instance = value
}

function createDefaultGitDependency(): GitDependency {
  return new GitDependency({
    platform: process.platform,
    arch: process.arch,
    homeDir: homedir(),
    now: () => Date.now(),
    getEnvironment: () => getLoginEnvironment(getBeecodeaiDir()),
    probeBash: (bashPath, env) => probeVersion(bashPath, ['-lc', 'git --version'], env),
    probeGit: (env) => probeVersion('git', ['--version'], env),
    fetchText: (url, timeoutMs) => fetchTextWithPowerShell(url, timeoutMs),
    download: (url, target, timeoutMs) => downloadWithPowerShell(url, target, timeoutMs),
    verifyAuthenticode: (file) => verifyAuthenticode(file),
    extract: (file, targetDir) => extractPortableGit(file, targetDir),
    hasActiveWorkers: () => runtimeWorkerRegistry.hasActive(),
    clearEnvironment: clearLoginEnvironmentCache,
    onInstalled: () => getRuntimeManager().invalidateVersions(),
  })
}

function probeVersion(
  executable: string,
  args: string[],
  env: Readonly<Record<string, string>>,
): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        env: { ...env },
        timeout: PROBE_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        resolve(gitVersionFromOutput(stdout))
      },
    )
  })
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function runPowerShell(script: string, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        encoding: 'buffer',
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '')
          reject(new Error(detail.trim() || error.message))
          return
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout))
      },
    )
  })
}

async function fetchTextWithPowerShell(url: string, timeoutMs: number): Promise<string> {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000))
  const script = [
    "$ProgressPreference='SilentlyContinue'",
    `$r=Invoke-WebRequest -UseBasicParsing -Uri ${psQuote(url)} -TimeoutSec ${seconds}`,
    'if ($r.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($r.Content) } else { [string]$r.Content }',
  ].join('; ')
  return (await runPowerShell(script, timeoutMs)).toString('utf8')
}

async function downloadWithPowerShell(
  url: string,
  target: string,
  timeoutMs: number,
): Promise<void> {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000))
  const script = [
    "$ProgressPreference='SilentlyContinue'",
    `Invoke-WebRequest -UseBasicParsing -Uri ${psQuote(url)} -OutFile ${psQuote(target)} -TimeoutSec ${seconds}`,
  ].join('; ')
  await runPowerShell(script, timeoutMs)
}

async function verifyAuthenticode(file: string): Promise<boolean> {
  const script = `$s=Get-AuthenticodeSignature -FilePath ${psQuote(file)}; [string]$s.Status`
  const output = (await runPowerShell(script, 30_000)).toString('utf8').trim()
  return output === 'Valid'
}

async function extractPortableGit(file: string, targetDir: string): Promise<void> {
  // PortableGit is a GUI 7z SFX: `& $file` returns before extraction finishes.
  // Wait for the child and check its exit code before probing the directory.
  const script = [
    "$ErrorActionPreference='Stop'",
    `$p=Start-Process -FilePath ${psQuote(file)} -ArgumentList @('-y', ${psQuote(`-o${targetDir}`)}) -Wait -PassThru -WindowStyle Hidden`,
    'if ($p.ExitCode -ne 0) { throw "PortableGit exited with code $($p.ExitCode)" }',
  ].join('; ')
  await runPowerShell(script, 120_000)
}
