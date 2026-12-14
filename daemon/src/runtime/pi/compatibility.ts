import { compareSemver, extractSemver } from '../version-utils'

/**
 * Pi 代码模式的最低版本。
 *
 * codemode 从 0.99.0 起就有，但 CLI 的 `--tools +name` 追加语法到 1.1.0 才支持；
 * 0.99–1.0.4 会把 `+codemode` 当普通工具名，工具清单变成 0 个且不报错。
 */
export const PI_CODEMODE_MIN_VERSION = '1.1.0'

export function supportsPiCodemode(version: string | undefined | null): boolean {
  const parsed = extractSemver(version)
  if (!parsed) return false
  return compareSemver(parsed, PI_CODEMODE_MIN_VERSION) >= 0
}

/**
 * bash 后台扩展的最低 pi 版本：公开的 operations 执行钩子、getShellConfig 与
 * sendMessage(followUp) 在 1.5.1 / 1.10.0 上实测通过（Linux / macOS / Android / Windows，
 * 1.8+ 的 Windows 环境变量命令传递在 1.10.0 上实测）；
 * 低于它不传 --extension，保持内置 bash（等于今天的行为）。
 */
export const PI_BASH_BACKGROUND_MIN_VERSION = '1.5.1'

export function supportsPiBashBackground(version: string | undefined | null): boolean {
  const parsed = extractSemver(version)
  if (!parsed) return false
  return compareSemver(parsed, PI_BASH_BACKGROUND_MIN_VERSION) >= 0
}

/**
 * pi 音视频理解扩展的最低版本：公开的 read 工具工厂、before_provider_request
 * 钩子与会话 toolResult details 在 1.5.1 / 1.8.0 实测通过；低于它不传
 * --extension，read 保持今天的行为。
 */
export const PI_MEDIA_MIN_VERSION = '1.5.1'

export function supportsPiMediaExtension(version: string | undefined | null): boolean {
  const parsed = extractSemver(version)
  if (!parsed) return false
  return compareSemver(parsed, PI_MEDIA_MIN_VERSION) >= 0
}

export function isPiNodeVersionSupported(value: string): boolean {
  const match = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)/u.exec(value)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 22 || (major === 22 && minor >= 19)
}
