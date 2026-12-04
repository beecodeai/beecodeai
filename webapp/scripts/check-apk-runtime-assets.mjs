import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const runtime = 'assets/runtime/'
const termuxAsset = 'assets/termux-bootstrap.zip.zst'

function unzip(apk, ...args) {
  return execFileSync('unzip', ['-p', apk, ...args], { encoding: 'utf8' })
}

function listZip(path) {
  return execFileSync('unzip', ['-Z1', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .trimEnd()
    .split('\n')
}

// 对最终 APK 核对资产；AGP 可能变换原始文件（例如曾把 .gz 解开），不能只检查组装目录。
export function checkApkRuntimeAssets(apkPath) {
  const apk = resolve(apkPath)
  const entries = new Set(listZip(apk))
  const manifest = unzip(apk, runtime + 'manifest.txt')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('LINK:'))
    .map((line) => line.split('\t')[0])
  const repairs = new Set(
    JSON.parse(unzip(apk, runtime + 'integrity.json')).files.map(({ path }) => path),
  )
  const dir = mkdtempSync(join(tmpdir(), 'bee-runtime-apk-'))
  try {
    const zip = join(dir, 'runtime-extra.zip')
    execFileSync('bash', [
      '-o',
      'pipefail',
      '-c',
      'unzip -p "$1" assets/runtime-extra.zip.zst | zstd -dq -o "$2"',
      'check-apk-runtime-assets',
      apk,
      zip,
    ])
    const archived = new Set(listZip(zip))
    const missing = manifest.filter((path) =>
      repairs.has(path) ? !entries.has(`${runtime}${path}.zst`) : !archived.delete(path),
    )
    if (archived.size > 0)
      throw new Error(`APK 运行时归档包含清单外文件：${[...archived].slice(0, 5).join(', ')}`)
    // Termux 首装资产必须存在且是 Stored：运行时用 AssetManager.openFd 顺序读，
    // 被 aapt 二次压缩时 openFd 会直接失败（只有首启才暴露）。
    if (!entries.has(termuxAsset)) {
      missing.push(termuxAsset)
    } else {
      const listing = execFileSync('unzip', ['-lv', apk], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
      const line = listing.split('\n').find((row) => row.trimEnd().endsWith(' ' + termuxAsset))
      if (!line) missing.push(termuxAsset + '（unzip -lv 里没有这一条）')
      else if (!/\bStored\b/.test(line)) {
        throw new Error(
          `Termux 首装资产在 APK 里不是 Stored（运行时 openFd 会失败）：${termuxAsset}`,
        )
      }
    }
    return { checked: manifest.length, missing }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const isMain = process.argv[1]?.endsWith('check-apk-runtime-assets.mjs')
if (isMain) {
  const apk = process.argv[2]
  if (!apk) {
    console.error('用法：node scripts/check-apk-runtime-assets.mjs <apk>')
    process.exit(2)
  }
  const { checked, missing } = checkApkRuntimeAssets(apk)
  if (missing.length > 0) {
    console.error(`清单里有、APK 里没有：${missing.length} 个（共校验 ${checked} 个）`)
    for (const path of missing.slice(0, 10)) console.error('  - ' + path)
    process.exit(1)
  }
  console.log(`APK 运行时资产校验通过：${checked} 个普通文件全部存在`)
}
