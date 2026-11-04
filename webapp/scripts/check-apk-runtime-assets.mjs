import { execFileSync } from 'node:child_process'

/**
 * 校验"安装清单里的普通文件"都真实存在于 APK 的 assets 里（44613）。
 *
 * 为什么要对着 APK 比、而不是 assets 目录：AGP 的资源合并会做隐式变换
 * （实测把 npm 手册的 .gz 解压并去掉扩展名），assets 目录与清单都看不出来，
 * 只有 APK 里的条目才是安装器真正能读到的东西。
 *
 * LINK: 行跳过：符号链接和目录本来就不会作为 zip 条目存在。
 */
export function checkApkRuntimeAssets(apkPath) {
  const entries = new Set(
    execFileSync('unzip', ['-Z1', apkPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  )
  const manifest = execFileSync('unzip', ['-p', apkPath, 'assets/runtime/manifest.txt'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const missing = []
  let checked = 0
  for (const raw of manifest.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith('LINK:')) continue
    const path = line.split('\t')[0]
    checked += 1
    if (!entries.has(`assets/runtime/${path}`)) missing.push(path)
  }
  return { checked, missing }
}

const isMain = process.argv[1] && process.argv[1].endsWith('check-apk-runtime-assets.mjs')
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
