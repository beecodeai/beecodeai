/**
 * OpenCode 产品解析：桌面版内置 CLI 与 PATH CLI 的统一事实来源。
 *
 * OpenCode 官方从 2.x 起提供桌面版（macOS .app / Linux deb / Windows setup），
 * 桌面版把 CLI 放在应用资源目录内，默认不写入 PATH；Linux 桌面 deb 还会把 GUI
 * 主程序安装成 PATH 上的 `opencode`（`--version` 输出 `opencode-rune ...`）。
 *
 * presence、版本查询与会话启动必须共用这里的解析，避免出现
 * 「页面说可用、会话起不来」或「把 GUI 当 CLI」的判断漂移。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  type ExternalProduct,
  resolveExternalProduct,
  resolveSessionStartupProduct,
} from '../external-product'
import { compareSemver, extractSemver } from '../version-utils'

/** OpenCode 适配只支持 v2 及以上（负责人已确认 v1 下线）。 */
export const OPENCODE_MIN_VERSION = '2.0.0'

export type OpenCodeProductKind = 'desktop' | 'cli'

export interface OpenCodeProduct extends ExternalProduct {
  kind: OpenCodeProductKind
}

export interface OpenCodeResolveOptions {
  platform?: NodeJS.Platform
  arch?: string
  homeDir?: string
  /** macOS: app bundle dirs to probe in order; defaults to /Applications then ~/Applications. */
  applicationDirs?: string[]
  /** Windows: LOCALAPPDATA root; defaults to process.env.LOCALAPPDATA. */
  localAppData?: string
}

/** 桌面版内置 CLI 与它的 version 文件；两者必须同时存在。 */
interface DesktopOpenCodeCandidate {
  executable: string
  versionFile: string
}

function resolveHome(options: OpenCodeResolveOptions): string {
  return options.homeDir ?? homedir()
}

/**
 * 桌面版安装位置候选。
 *
 * - macOS：官方 DMG 默认拖入 /Applications；用户也可装到 ~/Applications。
 * - Linux：deb/rpm 把真 CLI 放在 /usr/share/opencode/opencode-cli；
 *   AppImage 解包目录不同，不在自动探测范围。
 * - Windows：官方 setup /S 装到 %LOCALAPPDATA%\Programs\ai.opencode.desktop\，
 *   CLI 与版本文件直接在该目录（Windows 真机实测）。
 */
export function desktopOpenCodeCandidates(
  options: OpenCodeResolveOptions = {},
): DesktopOpenCodeCandidate[] {
  const platform = options.platform ?? process.platform
  const home = resolveHome(options)
  if (platform === 'darwin') {
    const appDirs = options.applicationDirs ?? [
      join('/Applications', 'OpenCode.app'),
      join(home, 'Applications', 'OpenCode.app'),
    ]
    return appDirs.map((appDir) => {
      const resources = join(appDir, 'Contents', 'Resources')
      return {
        executable: join(resources, 'opencode-cli'),
        versionFile: join(resources, 'opencode-cli.version'),
      }
    })
  }
  if (platform === 'linux') {
    const dir = '/usr/share/opencode'
    return [
      {
        executable: join(dir, 'opencode-cli'),
        versionFile: join(dir, 'opencode-cli.version'),
      },
    ]
  }
  if (platform === 'win32') {
    const localAppData = options.localAppData ?? process.env.LOCALAPPDATA
    if (!localAppData) return []
    // Windows 真机实测：setup /S 装到 %LOCALAPPDATA%\Programs\ai.opencode.desktop\，
    // CLI 与版本文件直接在该目录（不是 resources 子目录）。
    const root = join(localAppData, 'Programs', 'ai.opencode.desktop')
    return [
      {
        executable: join(root, 'opencode-cli.exe'),
        versionFile: join(root, 'opencode-cli.version'),
      },
    ]
  }
  return []
}

export interface DesktopOpenCodeProduct extends ExternalProduct {
  kind: 'desktop'
  versionFile: string
}

/** 只查文件系统、不执行进程；presence/版本查询共用。 */
export function resolveDesktopOpenCodeProduct(
  options: OpenCodeResolveOptions = {},
): DesktopOpenCodeProduct | undefined {
  for (const candidate of desktopOpenCodeCandidates(options)) {
    if (!existsSync(candidate.executable) || !existsSync(candidate.versionFile)) continue
    let version: string
    try {
      version = readFileSync(candidate.versionFile, 'utf8').trim()
    } catch {
      continue
    }
    if (!version) continue
    return {
      kind: 'desktop',
      executable: candidate.executable,
      version,
      versionFile: candidate.versionFile,
    }
  }
  return undefined
}

/**
 * Linux 桌面 deb 会把 GUI 主程序命名为 `opencode`，其 --version 输出以
 * `opencode-rune` 开头；这不是引擎可执行文件，必须拒绝。
 */
export function isOpenCodeCliVersionOutput(rawVersion: string): boolean {
  return !/^opencode-rune\b/i.test(rawVersion.trim())
}

function toCliProduct(product: ExternalProduct | undefined): OpenCodeProduct | undefined {
  if (!product) return undefined
  if (!isOpenCodeCliVersionOutput(product.version)) return undefined
  return { kind: 'cli', executable: product.executable, version: product.version }
}

/**
 * 解析 OpenCode 可用产品：桌面版内置 CLI 优先，其次 PATH 上的 CLI。
 * 不满足最低版本时抛出可读错误，由 runtimeInfo 转成 unavailableReason 或由会话启动直接报错。
 */
export async function resolveOpenCodeProduct(
  options: OpenCodeResolveOptions = {},
): Promise<OpenCodeProduct | undefined> {
  const desktop = resolveDesktopOpenCodeProduct(options)
  if (desktop) {
    assertOpenCodeVersionSupported(desktop.version)
    return desktop
  }
  const cli = toCliProduct(await resolveExternalProduct('opencode', options))
  if (cli) assertOpenCodeVersionSupported(cli.version)
  return cli
}

/** 会话启动可以等冷文件，超时更宽。 */
export async function resolveOpenCodeSessionProduct(
  options: OpenCodeResolveOptions = {},
): Promise<OpenCodeProduct | undefined> {
  const desktop = resolveDesktopOpenCodeProduct(options)
  if (desktop) {
    assertOpenCodeVersionSupported(desktop.version)
    return desktop
  }
  const cli = toCliProduct(await resolveSessionStartupProduct('opencode', options))
  if (cli) assertOpenCodeVersionSupported(cli.version)
  return cli
}

/** 从产品原始版本串或文件版本串取 semver。 */
export function openCodeSemver(product: OpenCodeProduct | undefined): string | undefined {
  return extractSemver(product?.version)
}

/** 版本门槛错误文案：用户能据此行动（升级或点安装）。 */
export function openCodeVersionError(version: string | undefined): Error {
  const current = version ?? '未知'
  return new Error(
    `OpenCode 需要 ${OPENCODE_MIN_VERSION} 或更高版本（当前 ${current}），请升级或点击「安装」重新安装 OpenCode。`,
  )
}

/** 低版本（v1）在版本查询与会话启动两处都必须被拦住。 */
export function assertOpenCodeVersionSupported(version: string | undefined): void {
  if (!isOpenCodeVersionSupported(version)) {
    throw openCodeVersionError(version)
  }
}

/** 文件系统/版本文件驱动的同步判定；不执行进程。 */
export function isOpenCodeVersionSupported(version: string | undefined): boolean {
  const semver = extractSemver(version)
  return semver !== undefined && compareSemver(semver, OPENCODE_MIN_VERSION) >= 0
}

interface StatusAvailability {
  available: boolean
  reason?: string
}

const STATUS_CACHE_TTL_MS = 60_000
let statusCache: { key: string; at: number; value: StatusAvailability } | undefined

/** 安装成功后由 RuntimeManager.invalidateVersions 清缓存，让下一次 status 立即复盘。 */
export function clearOpenCodeAvailabilityCache(): void {
  statusCache = undefined
}

/**
 * status / engines 视图的可用性判定：在 presence 的路径存在性之上，再确认
 * 解析出的是可用 v2 CLI（排除 Linux GUI、旧 v1 安装）。带短 TTL 缓存，
 * 避免 App 轮询时反复起版本进程。
 */
export async function getOpenCodeAvailability(searchPath: string): Promise<StatusAvailability> {
  const key = `${process.platform}:${searchPath}`
  const now = Date.now()
  if (statusCache && statusCache.key === key && now - statusCache.at < STATUS_CACHE_TTL_MS) {
    return statusCache.value
  }
  let value: StatusAvailability
  try {
    const product = await resolveOpenCodeProduct()
    value = product ? { available: true } : { available: false, reason: '未安装' }
  } catch (error) {
    value = {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  statusCache = { key, at: now, value }
  return value
}
