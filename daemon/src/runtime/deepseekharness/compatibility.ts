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
