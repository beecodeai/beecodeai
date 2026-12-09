import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const TERMUX_PREFIX = '/data/data/com.termux/files/usr/'

const isHidden = (name) => name.startsWith('.')

/**
 * 在 prefix 源树里解析链接的最终落点（不依赖磁盘上是否存在 Termux 绝对路径）。
 *
 * Termux 包里的链接大量写成 /data/data/com.termux/files/usr/... 绝对路径，构建机上不存在，
 * 不能直接用 realpath；这里把绝对前缀映射回 prefixRoot，再逐层跟随链接。解析不到返回 null。
 */
function resolvePrefixLink(absolute, prefixRoot) {
  let current = absolute
  const seen = new Set()
  for (let depth = 0; depth < 16; depth += 1) {
    if (seen.has(current)) return null
    seen.add(current)
    // prefix 外的绝对路径（系统库、/system/bin/sh 等）不归我们管，原样保留。
    if (current.startsWith('/') && !isUnderPrefix(current, prefixRoot)) return current
    const info = lstatSync(current, { throwIfNoEntry: false })
    if (!info) return null
    if (!info.isSymbolicLink()) {
      try {
        // 中间路径可能经过目录链接（如 lib/icu/current → 78.3），取真实落点再比较。
        return realpathSync(current)
      } catch {
        return current
      }
    }
    let target = readlinkSync(current)
    if (target.startsWith(TERMUX_PREFIX))
      target = join(prefixRoot, target.slice(TERMUX_PREFIX.length))
    else if (!isAbsolute(target)) target = resolve(dirname(current), target)
    current = target
  }
  return null
}

/** prefix 源树内的路径（含 prefixRoot 自身）。 */
function isUnderPrefix(path, prefixRoot) {
  return path === prefixRoot || path.startsWith(prefixRoot + sep)
}

/**
 * 生成 Android runtime assets 的 manifest 条目。
 *
 * assets 里不能保存符号链接（aapt 会把链接展开成副本，体积翻倍；我们的打包会直接丢掉链接），
 * 所以安装器按 manifest 重建：普通文件行 "path\t<0|1 可执行>"，符号链接行 "LINK:path\ttarget"。
 * 链接清单以 Termux prefix 源树为准（assets 树里已经不含链接），文件清单以 assets 树为准。
 * 点路径（如 node_modules/.bin）不打包，生成时也跳过，否则安装器会去取不存在的 asset。
 */
// 内置 Meilisearch（v1.56.1 裁剪版，见 deploy/meilisearch-android）是 aarch64 共享库，
// 不需要 glibc，也不需要可执行位：由 :search 进程 System.load 绝对路径加载。
// 条目照常由本文件按可执行位登记（第二列为 0）。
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

  const dropped = []
  const walkLinks = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (isHidden(entry.name)) continue
      const absolute = join(dir, entry.name)
      const relativePath = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) {
        const installedPath = `usr/${relativePath}`
        // 父目录没进包的链接本来就不登记（例如 include/ 下的头文件链接），不算丢失。
        if (!existsSync(dirname(join(runtimeRoot, installedPath)))) continue
        // 用 prefix 源树解析链接的真实落点，判断装完是否还有目标：链式链接、指向目录的链接
        // （如 usr/lib/icu/current）都能正确解析。拼装阶段按规则跳过文件后，指向它们的
        // 链接要在这里剔除，避免 manifest 留下断链（verifyRuntime 会直接失败）。
        const canonical = resolvePrefixLink(absolute, prefixRoot)
        if (canonical === null) {
          dropped.push(installedPath)
          continue
        }
        // 只校验 prefix 内的目标；prefix 外的系统路径原样保留。
        if (canonical === prefixRoot || canonical.startsWith(prefixRoot + sep)) {
          if (!existsSync(join(runtimeRoot, `usr/${relative(prefixRoot, canonical)}`))) {
            dropped.push(installedPath)
            continue
          }
        }
        let target = readlinkSync(absolute)
        // Termux 包里有少量链接写死 $PREFIX 绝对路径；安装到我们的 prefix 后要改成相对路径。
        if (target.startsWith(TERMUX_PREFIX)) {
          target = relative(dirname(installedPath), `usr/${target.slice(TERMUX_PREFIX.length)}`)
        }
        lines.push(`LINK:${installedPath}\t${target}`)
        continue
      }
      if (entry.isDirectory()) walkLinks(absolute, relativePath)
    }
  }

  walkFiles(runtimeRoot, '')
  walkLinks(prefixRoot, '')
  if (dropped.length > 0) {
    console.log(
      `manifest: 跳过 ${dropped.length} 个目标已不存在的链接（${dropped.slice(0, 5).join('、')}）`,
    )
  }
  return lines
}

/**
 * 服务启动必需的运行时刻表（自愈只校验/恢复这些，不逐包全量恢复）：
 * bun、postgres、meilisearch + 它们依赖的库（含 soname 链接）+ server/daemon 的 JS 资产。
 *
 * libicu 的库名就是包版本（79.1 → libicuuc.so.79.1）、soname 链接取 major（→ .so.79），
 * 从 lock 推导，升级时不用再改这里；libxml2/zlib 的 soname 与包版本不同，仍写死。
 */
/** libicu 版本从 lock 读；调用时读，导入本脚本不应产生文件系统依赖（单测在 jsdom 里导入它）。 */
function libicuVersion() {
  const lock = JSON.parse(
    readFileSync(
      new URL('../../deploy/android-runtime/packages.lock.json', import.meta.url),
      'utf8',
    ),
  )
  const version = lock.termux.packages.find((pkg) => pkg.package === 'libicu')?.version
  if (!version) throw new Error('packages.lock.json 里找不到 libicu')
  return version
}

function integrityFiles() {
  const version = libicuVersion()
  return [
    'usr/bin/bun',
    'usr/bin/postgres',
    // 搜索是共享库：登记进启动必需集，缺了首启就没有搜索，而不是等到用户点搜索才报错。
    'usr/lib/libmeilisearch.so',
    // Bun 运行时与 ART 宿主也是共享库：daemon 起不来时首启就该报错，而不是等用户发现平台掉线。
    'usr/lib/libbun.so',
    'usr/lib/libbunhost.so',
    `usr/lib/libicuuc.so.${version}`,
    `usr/lib/libicui18n.so.${version}`,
    'usr/lib/libcrypto.so.3',
    'usr/lib/libssl.so.3',
    'usr/lib/libxml2.so.16.1.4',
    'usr/lib/libz.so.1.3.2',
    'usr/lib/libandroid-execinfo.so',
    'usr/lib/libandroid-shmem.so',
  ]
}

/** 必需库的 soname 链接；只写 size/sha 恢复不了链接，必须显式登记 target。 */
function integrityLinks() {
  const major = libicuVersion().split('.')[0]
  return [
    `usr/lib/libicuuc.so.${major}`,
    `usr/lib/libicui18n.so.${major}`,
    'usr/lib/libxml2.so.16',
    'usr/lib/libz.so.1',
    // Bun 按 argv[0] 结尾判断 bunx（is_bun_x），链接即等价，不需要第二个二进制。
    'usr/bin/bunx',
  ]
}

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
  const filePaths = new Set(integrityFiles())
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
  const links = integrityLinks().map((path) => {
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
