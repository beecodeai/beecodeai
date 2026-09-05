export function isDeepSeekHarnessNodeVersionSupported(value: string): boolean {
  const match = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)/u.exec(value)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major >= 24 || (major === 22 && minor >= 19)
}
