import { createHash } from 'node:crypto'
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const TERMUX_PREFIX = '/data/data/com.termux/files/usr/'

const isHidden = (name) => name.startsWith('.')

/**
 * 生成 Android runtime assets 的 manifest 条目。
 *
 * assets 里不能保存符号链接（aapt 会把链接展开成副本，体积翻倍；我们的打包会直接丢掉链接），
 * 所以安装器按 manifest 重建：普通文件行 "path\t<0|1 可执行>"，符号链接行 "LINK:path\ttarget"。
 * 链接清单以 Termux prefix 源树为准（assets 树里已经不含链接），文件清单以 assets 树为准。
 * 点路径（如 node_modules/.bin）不打包，生成时也跳过，否则安装器会去取不存在的 asset。
 */
// 内置 Meilisearch（v1.56.1 裁剪版，见 deploy/meilisearch-android）是原生 aarch64 二进制，
// 不需要 glibc；它和别的组件一样由本文件按可执行位登记，所以源码树里必须带 +x，
// 否则 RuntimeInstaller 装出来不可执行（manifest 第二列决定）。
// 将来若加入 glibc 动态链接的二进制：随包带 3.6MB glibc，用
// `ld-linux-aarch64.so.1 --library-path <lib>` 启动；musl 静态构建不需要 loader。
export function collectManifestEntries({ runtimeRoot, prefixRoot }) {
  if (!existsSync(runtimeRoot)) throw new Error(`runtime not found: ${runtimeRoot}`)
  if (!existsSync(prefixRoot)) throw new Error(`prefix not found: ${prefixRoot}`)
  const lines = []

  const walkFiles = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (isHidden(entry.name)) continue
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

  const walkLinks = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (isHidden(entry.name)) continue
      const absolute = join(dir, entry.name)
      const relativePath = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) {
        let target = readlinkSync(absolute)
        const installedPath = `usr/${relativePath}`
        // Termux 包里有少量链接写死 $PREFIX 绝对路径；安装到我们的 prefix 后要改成相对路径。
        if (target.startsWith(TERMUX_PREFIX)) {
          target = relative(dirname(installedPath), `usr/${target.slice(TERMUX_PREFIX.length)}`)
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
  return lines
}

/**
 * 服务启动必需的运行时刻表（自愈只校验/恢复这些，不逐包全量恢复）：
 * bun、postgres、meilisearch + 它们依赖的库（含 soname 链接）+ server/daemon 的 JS 资产。
 */
export const INTEGRITY_FILES = [
  'usr/bin/bun',
  'usr/bin/postgres',
  'usr/bin/meilisearch',
  'usr/lib/libicuuc.so.78.3',
  'usr/lib/libicui18n.so.78.3',
  'usr/lib/libcrypto.so.3',
  'usr/lib/libssl.so.3',
  'usr/lib/libxml2.so.16.1.4',
  'usr/lib/libz.so.1.3.2',
  'usr/lib/libandroid-execinfo.so',
  'usr/lib/libandroid-shmem.so',
]

/** 必需库的 soname 链接；只写 size/sha 恢复不了链接，必须显式登记 target。 */
export const INTEGRITY_LINKS = [
  'usr/lib/libicuuc.so.78',
  'usr/lib/libicui18n.so.78',
  'usr/lib/libxml2.so.16',
  'usr/lib/libz.so.1',
]

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * 生成 <runtimeRoot>/integrity.json：启动自愈用。
 * 文件带 size/sha256/可执行位，链接带 target；server/daemon 的资产按 manifest 里的条目全收。
 */
export function writeRuntimeIntegrity({ runtimeRoot }) {
  const manifestPath = join(runtimeRoot, 'manifest.txt')
  if (!existsSync(manifestPath)) throw new Error(`integrity 需要先有 manifest：${manifestPath}`)
  const manifest = readFileSync(manifestPath, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
  const linksInManifest = new Map()
  const filePaths = new Set(INTEGRITY_FILES)
  for (const line of manifest) {
    const [path, extra] = line.split('\t')
    if (path.startsWith('LINK:')) {
      linksInManifest.set(path.slice('LINK:'.length), extra ?? '')
      continue
    }
    if (path.startsWith('server/dist/') || path.startsWith('daemon/')) filePaths.add(path)
  }

  const files = [...filePaths].map((path) => {
    const absolute = join(runtimeRoot, path)
    if (!existsSync(absolute)) throw new Error(`integrity 清单里的文件不存在：${path}`)
    const buffer = readFileSync(absolute)
    return {
      path,
      size: buffer.length,
      sha256: sha256(buffer),
      exec: (statSync(absolute).mode & 0o111) === 0 ? 0 : 1,
    }
  })
  const links = INTEGRITY_LINKS.map((path) => {
    const target = linksInManifest.get(path)
    if (!target) throw new Error(`integrity 清单里的链接没有 manifest 条目：${path}`)
    return { path, target }
  })
  const payload = { version: 1, files, links }
  writeFileSync(join(runtimeRoot, 'integrity.json'), `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

/** 写入 <runtimeRoot>/manifest.txt，返回写入的 manifest 条目。 */
export function writeRuntimeManifest({ runtimeRoot, prefixRoot }) {
  const lines = collectManifestEntries({ runtimeRoot, prefixRoot })
  writeFileSync(join(runtimeRoot, 'manifest.txt'), `${lines.join('\n')}\n`)
  return lines
}

function arg(name) {
  const index = process.argv.indexOf(name)
  if (index < 0 || !process.argv[index + 1]) throw new Error(`missing ${name}`)
  return process.argv[index + 1]
}

function main() {
  const runtimeRoot = arg('--runtime')
  const prefixRoot = arg('--prefix')
  // integrity 必须在全部资产（含后装的 Meilisearch/shim）就位后再生成。
  if (process.argv.includes('--integrity-only')) {
    const payload = writeRuntimeIntegrity({ runtimeRoot })
    console.log(`integrity files=${payload.files.length} links=${payload.links.length}`)
    return
  }
  const lines = writeRuntimeManifest({ runtimeRoot, prefixRoot })
  const links = lines.filter((line) => line.startsWith('LINK:')).length
  console.log(`manifest entries=${lines.length} links=${links}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
