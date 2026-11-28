/**
 * tea 官方制品：这里只维护「平台/架构 → 上游文件名」的映射，版本由调用方传入。
 *
 * 44355 之后 tea 不再随 Server 镜像/离线包发布，daemon 从 Gitea 官方
 * dl.gitea.com 取版本、按本机平台下载；完全离线环境不支持自动安装，需手工安装。
 *
 * 安全模型是「信任 HTTPS + 官方源」，不在这里绑定 sha256：
 * 哈希与二进制来自同一来源，源被投毒时哈希一样是毒；传输篡改 HTTPS 已覆盖。
 * 绑定哈希的真实代价是每次上游发版都要改代码，忘了就拒绝一个完全正常的官方包。
 * 不要在这里加回 sha256。
 */
export const TEA_VERSION_JSON_URL = 'https://dl.gitea.com/tea/version.json'
const TEA_DOWNLOAD_BASE = 'https://dl.gitea.com/tea'
const TEA_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** 上游发布的文件名（含版本号）与官方下载地址。 */
export interface TeaArtifact {
  file: string
  url: string
}

// 只支持上游确实发布过的组合；不根据 platform/arch 猜文件名。
const TEA_TARGETS: Readonly<
  Record<string, { os: 'linux' | 'darwin' | 'windows'; arch: 'amd64' | 'arm64'; ext: string }>
> = {
  'linux-x64': { os: 'linux', arch: 'amd64', ext: '' },
  'linux-arm64': { os: 'linux', arch: 'arm64', ext: '' },
  // Android 上 process.platform 是 android，上游只发布 linux-arm64；手机端同样下这个制品，
  // 由 compat 层（proot + 最小运行库）执行，见 deploy/android-runtime/README.md。
  'android-arm64': { os: 'linux', arch: 'arm64', ext: '' },
  'darwin-x64': { os: 'darwin', arch: 'amd64', ext: '' },
  'darwin-arm64': { os: 'darwin', arch: 'arm64', ext: '' },
  'win32-x64': { os: 'windows', arch: 'amd64', ext: '.exe' },
}

/** 该平台是否在上游发布范围内；不支持时不要发起版本查询或下载。 */
export function isTeaTargetSupported(platform: NodeJS.Platform, arch: string): boolean {
  return Object.hasOwn(TEA_TARGETS, `${platform}-${arch}`)
}

/** 解析 dl.gitea.com/tea/version.json；格式不对直接失败，不猜版本。 */
export function parseTeaLatestVersion(text: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('tea version.json 不是合法 JSON')
  }
  const version = (parsed as { latest?: { version?: unknown } }).latest?.version
  if (typeof version !== 'string' || !TEA_VERSION_PATTERN.test(version)) {
    throw new Error('tea version.json 缺少合法的 latest.version')
  }
  return version
}

/** 按 platform/arch 与版本取官方制品；不支持的组合返回 null。 */
export function teaArtifactFor(
  platform: NodeJS.Platform,
  arch: string,
  version: string,
): TeaArtifact | null {
  const target = TEA_TARGETS[`${platform}-${arch}`]
  if (!target) return null
  if (!TEA_VERSION_PATTERN.test(version)) throw new Error(`tea 版本非法: ${version}`)
  const file = `tea-${version}-${target.os}-${target.arch}${target.ext}`
  return { file, url: `${TEA_DOWNLOAD_BASE}/${version}/${file}` }
}
