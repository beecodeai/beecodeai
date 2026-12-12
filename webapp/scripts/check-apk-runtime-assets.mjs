import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

const runtime = 'assets/runtime/'
const archiveAsset = 'assets/runtime.tar.zst'

function unzip(apk, ...args) {
  return execFileSync('unzip', ['-p', apk, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
}

function listZip(path) {
  return execFileSync('unzip', ['-Z1', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .trimEnd()
    .split('\n')
}

/** 运行归档里的条目名（tar 的 ./ 前缀与目录结尾斜杠都去掉）。 */
function listArchiveEntries(apk) {
  const output = execFileSync(
    'bash',
    [
      '-o',
      'pipefail',
      '-c',
      'unzip -p "$1" assets/runtime.tar.zst | zstd -dc | tar -tf -',
      'check-apk-runtime-assets',
      apk,
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  return new Set(
    output
      .split('\n')
      .filter((line) => line && line !== '.' && line !== './')
      .map((line) => line.replace(/^\.\//, '').replace(/\/$/, '')),
  )
}

// 对最终 APK 核对资产；AGP 可能变换原始文件（例如把 .gz 解开），不能只检查组装目录。
export function checkApkRuntimeAssets(apkPath) {
  const apk = resolve(apkPath)
  const entries = new Set(listZip(apk))
  const missing = []

  if (!entries.has(archiveAsset)) {
    missing.push(archiveAsset)
  } else {
    // 运行时用 AssetManager.openFd 顺序读，被 aapt 二次压缩时 openFd 会直接失败（只有首启才暴露）。
    const listing = execFileSync('unzip', ['-lv', apk], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
    const line = listing.split('\n').find((row) => row.trimEnd().endsWith(' ' + archiveAsset))
    if (!line) missing.push(archiveAsset + '（unzip -lv 里没有这一条）')
    else if (!/\bStored\b/.test(line)) {
      throw new Error(`运行时归档在 APK 里不是 Stored（openFd 会失败）：${archiveAsset}`)
    }
  }

  if (!entries.has(runtime + 'integrity.json')) {
    missing.push(runtime + 'integrity.json')
    return { checked: 0, missing }
  }

  const integrity = JSON.parse(unzip(apk, runtime + 'integrity.json'))
  if (missing.length > 0) return { checked: 0, missing }

  const archived = listArchiveEntries(apk)
  const required = ['usr/bin/node']
  const checked = [
    ...new Set([
      ...required,
      ...integrity.files.map(({ path }) => path),
      ...integrity.links.map(({ path }) => path),
    ]),
  ]
  for (const path of checked) {
    if (!archived.has(path)) missing.push(path)
  }
  return { checked: checked.length, missing }
}

const isMain = process.argv[1]?.endsWith('check-apk-runtime-assets.mjs')
if (isMain) {
  // --json：给其它模块的测试当只读 CLI 用（跨模块只走子进程，不 import）；结果始终打到 stdout。
  const asJson = process.argv.includes('--json')
  const apk = process.argv.find((value, index) => index > 1 && value !== '--json')
  if (!apk) {
    console.error('用法：node scripts/check-apk-runtime-assets.mjs [--json] <apk>')
    process.exit(2)
  }
  const { checked, missing } = checkApkRuntimeAssets(apk)
  if (asJson) {
    console.log(JSON.stringify({ checked, missing }))
    process.exit(missing.length > 0 ? 1 : 0)
  }
  if (missing.length > 0) {
    console.error(`运行时归档里缺少：${missing.length} 个（共校验 ${checked} 个）`)
    for (const path of missing.slice(0, 10)) console.error('  - ' + path)
    process.exit(1)
  }
  console.log(`APK 运行时资产校验通过：归档含全部 ${checked} 个必需条目`)
}
