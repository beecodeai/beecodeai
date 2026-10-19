/// 钉死的 Velopack vpk 版本（与 Rust crate velopack 同版本）。
/// --noStub 只在该版本可用，用于得到「无 stub」布局（任务要求 + 记忆 570 的 ASCII 打包成员）。
export const VPK_VERSION = '1.3.39-g8d2844f'

/// buildId YYYYMMDDHHMMSS-<sha12> → 单调 semver 1.<YYYYMMDD>.<HHMMSS 十进制>。
/// 例：20261018112352-ab12cd34ef56 → 1.20261018.112352；01:02:03 → 10203；00:00:00 → 0。
export function packVersionFromBuildId(value) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-/.exec(value)
  if (!match) throw new Error('build id cannot be mapped to packVersion: ' + value)
  const date = match[1] + match[2] + match[3]
  const time = String(Number(match[4] + match[5] + match[6]))
  return '1.' + date + '.' + time
}
