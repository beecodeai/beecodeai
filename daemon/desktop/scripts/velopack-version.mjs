import { readFileSync } from 'node:fs'

/**
 * vpk 期望版本不写死在这里：唯一真源是桌面 Rust 依赖（src-tauri/Cargo.toml 的
 * velopack 精确 pin）。打包器必须与更新器库同版本，所以 CLI 跟随 crate；
 * crate 升版时自动跟随，不会出现两份版本号漂移。
 */
export function readVpkVersion(
  cargoToml = new URL('../src-tauri/Cargo.toml', import.meta.url),
) {
  const toml = readFileSync(cargoToml, 'utf8')
  const dependency = /^\s*velopack\s*=\s*\{([^}]*)\}\s*$/m.exec(toml)
  const version = dependency && /version\s*=\s*"=([^"]+)"/.exec(dependency[1] ?? '')
  if (!version?.[1]) {
    throw new Error(
      'src-tauri/Cargo.toml 必须以精确版本（velopack = { version = "=x.y.z" }）声明依赖',
    )
  }
  return version[1]
}

/// buildId YYYYMMDDHHMMSS-<sha12> → 单调 semver 1.<YYYYMMDD>.<HHMMSS 十进制>。
/// 例：20261018112352-ab12cd34ef56 → 1.20261018.112352；01:02:03 → 10203；00:00:00 → 0。
export function packVersionFromBuildId(value) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-/.exec(value)
  if (!match) throw new Error('build id cannot be mapped to packVersion: ' + value)
  const date = match[1] + match[2] + match[3]
  const time = String(Number(match[4] + match[5] + match[6]))
  return '1.' + date + '.' + time
}
