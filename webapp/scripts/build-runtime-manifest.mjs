import { existsSync, readdirSync, readlinkSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

/**
 * 生成 Android runtime assets 的 manifest.txt。
 *
 * assets 里不能保存符号链接（aapt 会把链接展开成副本，体积翻倍；我们的打包会直接丢掉链接），
 * 所以安装器按 manifest 重建：普通文件行 "path\t<0|1 可执行>"，符号链接行 "LINK:path\ttarget"。
 * 链接清单以 Termux prefix 源树为准（assets 树里已经不含链接），文件清单以 assets 树为准。
 *
 * 用法：node scripts/build-runtime-manifest.mjs --runtime <assets/runtime> --prefix <termux usr>
 *   --runtime  runtime assets 目录（含 usr/、server/、daemon/、pi/、web/）
 *   --prefix   带符号链接的 Termux prefix（通常是 usr 目录）
 */
function arg(name) {
  const index = process.argv.indexOf(name)
  if (index < 0 || !process.argv[index + 1]) throw new Error(`missing ${name}`)
  return process.argv[index + 1]
}

const runtimeRoot = arg('--runtime')
const prefixRoot = arg('--prefix')
if (!existsSync(runtimeRoot)) throw new Error(`runtime not found: ${runtimeRoot}`)
if (!existsSync(prefixRoot)) throw new Error(`prefix not found: ${prefixRoot}`)

const lines = []
const skip = (name) => name.startsWith('.')

function walkFiles(dir, rel) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip(entry.name)) continue
    const absolute = join(dir, entry.name)
    const relativePath = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      walkFiles(absolute, relativePath)
      continue
    }
    if (!entry.isFile()) continue
    const executable = (statSync(absolute).mode & 0o111) !== 0
    lines.push(`${relativePath}\t${executable ? '1' : '0'}`)
  }
}

function walkLinks(dir, rel) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip(entry.name)) continue
    const absolute = join(dir, entry.name)
    const relativePath = rel ? rel + '/' + entry.name : entry.name
    if (entry.isSymbolicLink()) {
      let target = readlinkSync(absolute)
      const installedPath = `usr/${relativePath}`
      // Termux 包里有少量链接写死 $PREFIX 绝对路径；安装到我们的 prefix 后要改成相对路径。
      const termuxPrefix = '/data/data/com.termux/files/usr/'
      if (target.startsWith(termuxPrefix)) {
        target = relative(dirname(installedPath), `usr/${target.slice(termuxPrefix.length)}`)
      }
      // 只登记落地后父目录确实存在的链接，避免 manifest 指向 assets 里没有的目录。
      if (existsSync(dirname(join(runtimeRoot, installedPath)))) {
        lines.push(`LINK:${installedPath}\t${target}`)
      }
      continue
    }
    if (entry.isDirectory()) walkLinks(absolute, relativePath)
  }
}

walkFiles(runtimeRoot, '')
walkLinks(prefixRoot, '')
writeFileSync(join(runtimeRoot, 'manifest.txt'), `${lines.join('\n')}\n`)
const links = lines.filter((line) => line.startsWith('LINK:')).length
console.log(`manifest entries=${lines.length} links=${links}`)
