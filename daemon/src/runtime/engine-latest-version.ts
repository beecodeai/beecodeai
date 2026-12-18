/**
 * 引擎最新版本的唯一解析入口。
 *
 * 包名、registry、dist-tag、固定版本全部来自 `engine-install-catalog`；这里只负责
 * 按来源类型取版本，不保存任何引擎事实。安装器（ToolInstaller）与升级兼容性检测
 * 脚本共用同一份判定——两边各写一份，registry 或 tag 改了就会有一边悄悄测错版本。
 */
import { existsSync } from 'node:fs'
import { latestSourceFor } from './engine-install-catalog'
import { extractSemver } from './version-utils'

/** `latestSourceFor` 的返回形状；catalog 是 JS，这里补一份类型。 */
type LatestSource =
  | {
      kind: 'npm'
      package: string
      registry: string
      tag?: string
      pinnedVersion?: string
    }
  | { kind: 'text'; url: string; extract: 'semver' | 'mimo-base' }
  | { kind: 'manifest'; urlTemplate: string }

export interface LatestVersionDependencies {
  /** 取 JSON（npm registry 的 dist-tag / 官方引擎 manifest）。 */
  fetchJson(url: string, timeoutMs: number): Promise<unknown>
  fetchText(url: string): Promise<string>
}

export interface LatestVersionTarget {
  platform?: NodeJS.Platform
  arch?: string
  musl?: boolean
}

/** Linux musl 判定（与官方安装脚本一致，只读文件系统，不额外起进程）。 */
export function detectMusl(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  if (platform !== 'linux') return false
  const suffix = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : undefined
  if (!suffix) return false
  return existsSync(`/lib/ld-musl-${suffix}.so.1`) || existsSync(`/lib/libc.musl-${suffix}.so.1`)
}

/** 官方 Antigravity manifest 的平台键（见 install.sh 的平台检测）。 */
export function antigravityManifestPlatform(target: LatestVersionTarget = {}): string | undefined {
  const platform = target.platform ?? process.platform
  const arch = (target.arch ?? process.arch) === 'arm64' ? 'arm64' : 'amd64'
  if (platform === 'linux')
    return `linux_${arch}${(target.musl ?? detectMusl(platform, target.arch ?? process.arch)) ? '_musl' : ''}`
  if (platform === 'darwin') return `darwin_${arch}`
  if (platform === 'win32') return `windows_${arch}`
  if (platform === 'android') return `android_${arch}`
  return undefined
}

/**
 * 解析引擎的最新版本；来源不可用时返回 undefined（不抛）。
 *
 * 失败按「没有最新版」处理：版本显示和升级入口都不能因为一次网络抖动消失，
 * 调用方据 undefined 走「版本未知」分支。
 */
export async function resolveLatestEngineVersion(
  toolId: string,
  dependencies: LatestVersionDependencies,
  target: LatestVersionTarget = {},
): Promise<string | undefined> {
  const source = latestSourceFor(toolId) as LatestSource | undefined
  if (!source) return undefined
  if (source.kind === 'npm') {
    if (source.pinnedVersion) return source.pinnedVersion
    return fetchNpmVersion(source, dependencies)
  }
  if (source.kind === 'manifest') return fetchManifestVersion(source, dependencies, target)
  const text = await dependencies.fetchText(source.url)
  if (source.extract === 'semver') return extractSemver(text)
  const base = text.match(/MIMO_FDS_BASE:-([^}"'\s]+)/)?.[1]
  if (!base) return undefined
  return extractSemver(await dependencies.fetchText(`${base.replace(/\/$/, '')}/releases/latest`))
}

/**
 * 读 npm 的 dist-tag 版本：直接请求 registry，不再起 PowerShell + npm
 * （Windows 上一条 `npm view` 要 2 秒以上）。
 */
async function fetchManifestVersion(
  source: Extract<LatestSource, { kind: 'manifest' }>,
  dependencies: LatestVersionDependencies,
  target: LatestVersionTarget,
): Promise<string | undefined> {
  const platform = antigravityManifestPlatform(target)
  if (!platform) return undefined
  const url = source.urlTemplate.replace('{platform}', platform)
  try {
    const body = (await dependencies.fetchJson(url, 5_000)) as { version?: unknown }
    return typeof body.version === 'string' ? extractSemver(body.version) : undefined
  } catch {
    return undefined
  }
}

async function fetchNpmVersion(
  source: Extract<LatestSource, { kind: 'npm' }>,
  dependencies: LatestVersionDependencies,
): Promise<string | undefined> {
  const url = `${source.registry}/${source.package}/${source.tag ?? 'latest'}`
  try {
    const body = (await dependencies.fetchJson(url, 5_000)) as { version?: unknown }
    return typeof body.version === 'string' ? extractSemver(body.version) : undefined
  } catch {
    return undefined
  }
}
