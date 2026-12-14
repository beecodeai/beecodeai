import { compareSemver, extractSemver } from '../version-utils'

export function isDeepSeekHarnessNodeVersionSupported(value: string): boolean {
  const match = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)/u.exec(value)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major >= 24 || (major === 22 && minor >= 19)
}

/**
 * 只支持 0.2.x 起的 dsh：0.2 起 acp profile 才提供 PTC runtime（ptc-runtime），
 * 且会话事件布局为 v4。用 major/minor 比较绕开 prerelease（0.2.0-rc.2 按 semver
 * 小于 0.2.0）。无上限：0.3+/1.x 都放行。
 */
export function isDeepSeekHarnessVersionSupported(value: string): boolean {
  const match = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)/u.exec(value)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 0 || minor >= 2
}

/**
 * 工具注册插件改名的版本分界。
 *
 * 0.2.2 起 `tools.mode` 被移除，PTC 改为挂执行器插件（`tool-executor-native` /
 * `tool-executor-ptc`）；0.2.3-alpha.3 起这两个插件改名为 `tool-registry-native` /
 * `tool-registry-ptc`。launch patch 按 id 匹配 base profile，旧 id 在新版上不存在，
 * 会被**静默忽略**——PTC 不会挂上，模型直接看到全部原生工具（本任务实测 0.3.0-rc.1
 * 暴露 23 个工具，本应只有 `run_code`）。
 *
 * 用完整 semver 比较（含 prerelease）而不是 major/minor：0.2.3-alpha.1、alpha.2
 * 仍用旧 id，只有 alpha.3 起才改名。
 */
export const DEEPSEEK_HARNESS_TOOL_REGISTRY_MIN_VERSION = '0.2.3-alpha.3'

export function usesToolRegistryPlugins(version: string | undefined | null): boolean {
  const parsed = extractSemver(version)
  if (!parsed) return false
  return compareSemver(parsed, DEEPSEEK_HARNESS_TOOL_REGISTRY_MIN_VERSION) >= 0
}
