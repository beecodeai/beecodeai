/**
 * 引擎最新版本的唯一解析入口。
 *
 * 包名、registry、dist-tag、固定版本全部来自 `engine-install-catalog`；这里只负责
 * 按来源类型取版本，不保存任何引擎事实。安装器（ToolInstaller）与升级兼容性检测
 * 脚本共用同一份判定——两边各写一份，registry 或 tag 改了就会有一边悄悄测错版本。
 */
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

export interface LatestVersionDependencies {
  /** 取 JSON（npm registry 的 dist-tag）。 */
  fetchJson(url: string, timeoutMs: number): Promise<unknown>
  fetchText(url: string): Promise<string>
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
): Promise<string | undefined> {
  const source = latestSourceFor(toolId) as LatestSource | undefined
  if (!source) return undefined
  if (source.kind === 'npm') {
    if (source.pinnedVersion) return source.pinnedVersion
    return fetchNpmVersion(source, dependencies)
  }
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
