/**
 * packages.lock.json：构建要从云盘取的文件清单，以及资产命名规则。
 *
 * 清单只有一张表：一个条目 = 一个文件 = 云盘上的相对路径 = 本地资产目录里的相对路径，
 * 带 size 与 sha256。没有分类、没有版本字段——"这一组文件属于哪个版本"由路径本身表达。
 *
 * 版本不写进清单：每个版本都有自己的真源（Meilisearch 的 version.txt、libbun 的
 * toolchain.lock.json、Termux release tag、ccusage 归档名）。需要时在这里按 path 派生，
 * 派生规则只有一份实现；登记时用同一组读取函数跑一遍，写进去读不出来就拒绝登记。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fail, REPO_ROOT } from './build-common.mjs'

export const LOCK_SCHEMA_VERSION = 2

const LOCK_RELATIVE_PATH = 'deploy/android-runtime/packages.lock.json'

export function sha256File(path) {
  const hash = createHash('sha256')
  hash.update(readFileSync(path))
  return hash.digest('hex')
}

/**
 * 移动云盘拒收带 ASCII 冒号的文件名；Debian 版本号只允许字母数字与 . + - : ~，
 * 不含下划线，所以把 `:` 换成 `_` 是无歧义、可逆的。
 */
export function normalizeAssetName(name) {
  return name.replace(/:/g, '_')
}

/**
 * deb 包名 = 文件名第一个 `_` 之前。
 *
 * Debian 包名字符集是 [a-z0-9+.-]，不含下划线，所以第一段永远是包名。版本段里的 epoch
 * 冒号在云盘文件名里是下划线，这里不还原——没有使用方（README 的"派生规则"记了原因）。
 */
export function debPackageName(file) {
  const base = file.slice(file.lastIndexOf('/') + 1)
  const index = base.indexOf('_')
  if (index <= 0) return null
  return base.slice(0, index)
}

/** deb 版本段 = 第一个与最后一个 `_` 之间（epoch 的冒号在云盘文件名里是下划线，这里不还原）。 */
export function debVersion(file) {
  const base = file.slice(file.lastIndexOf('/') + 1)
  const first = base.indexOf('_')
  const last = base.lastIndexOf('_')
  if (first <= 0 || last <= first) return null
  return base.slice(first + 1, last)
}

const BOOTSTRAP_ZIP = /^bootstrap\/bootstrap-aarch64-(.+)\.zip$/
const BOOTSTRAP_ARCHIVE = /^bootstrap\/bootstrap-aarch64-(.+)-([0-9a-f]{12})\.tar\.zst$/
const CCUSAGE = /^ccusage\/ccusage-linux-arm64-(.+)\.tgz$/
const SHA256 = /^[0-9a-f]{64}$/

/** 兼容层预编译产物的运行时文件名（装进运行树时用这个固定名）。 */
export const PREBUILT_NAMES = ['libtermux-exec-direct-ld-preload.so', 'linux-run']

/** 清单涉及的目录（云盘同步、夜间列目录都用它，不再维护第二份手写列表）。 */
export function lockDirs(lock) {
  const dirs = new Set()
  for (const entry of lock.files) {
    const index = entry.path.lastIndexOf('/')
    dirs.add(index < 0 ? '' : entry.path.slice(0, index))
  }
  return [...dirs].sort()
}

export function lockEntry(lock, path) {
  return lock.files.find((entry) => entry.path === path) ?? null
}

export function lockEntriesUnder(lock, prefix) {
  const normalized = prefix.endsWith('/') ? prefix : prefix + '/'
  return lock.files.filter((entry) => entry.path.startsWith(normalized))
}

export function readLock(repoRoot = REPO_ROOT) {
  const path = join(repoRoot, LOCK_RELATIVE_PATH)
  const lock = JSON.parse(readFileSync(path, 'utf8'))
  verifyLockShape(lock, path)
  return lock
}

/**
 * 清单自洽：格式版本、条目字段、无重复、按 path 升序。
 *
 * 排序也校验：清单是逐行 diff 的，顺序一乱每次重写都是整文件 diff，评审看不出真正改动。
 */
export function verifyLockShape(lock, source = 'packages.lock.json') {
  if (lock?.schemaVersion !== LOCK_SCHEMA_VERSION) {
    fail(
      `${source} 的 schemaVersion 不支持：${lock?.schemaVersion}（当前是 ${LOCK_SCHEMA_VERSION}；旧格式用 update-lock.mjs 重新生成）`,
    )
  }
  if (!Array.isArray(lock.files) || lock.files.length === 0) fail(`${source} 的 files 为空`)
  const seen = new Set()
  let previous = null
  for (const entry of lock.files) {
    const path = entry?.path
    if (typeof path !== 'string' || path.length === 0) fail(`${source} 有条目缺少 path`)
    if (seen.has(path)) fail(`${source} 有重复条目：${path}`)
    seen.add(path)
    if (!Number.isSafeInteger(entry.size) || entry.size < 0)
      fail(`${source} 的 ${path} 缺少合法 size`)
    if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256))
      fail(`${source} 的 ${path} 缺少合法 sha256`)
    if (previous !== null && !(previous < path))
      fail(`${source} 必须按 path 升序排列：${previous} 之后是 ${path}`)
    previous = path
  }
  return lock
}

/** 写清单：固定格式（一个文件一行、按 path 排序），diff 里一行就是一个文件的增删改。 */
export function writeLock(path, files) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const lines = sorted.map(
    (entry) =>
      `    { "path": ${JSON.stringify(entry.path)}, "size": ${entry.size}, "sha256": ${JSON.stringify(entry.sha256)} }`,
  )
  const text = `{\n  "schemaVersion": ${LOCK_SCHEMA_VERSION},\n  "files": [\n${lines.join(',\n')}\n  ]\n}\n`
  writeFileSync(path, text)
  return sorted
}

/**
 * bootstrap 的两条：官方 ZIP 与进 APK 的 zst。
 *
 * 版本从官方 ZIP 的文件名取（文件名规则本身就是"按 Termux release tag 命名"）；zst 名里的
 * sha12 必须是它自己内容的 sha 前 12 位：云盘 bootstrap/ 全体分支共用，靠内容区分重打包。
 */
export function bootstrapFiles(lock) {
  const zips = lock.files.filter((entry) => BOOTSTRAP_ZIP.test(entry.path))
  const archives = lock.files.filter((entry) => BOOTSTRAP_ARCHIVE.test(entry.path))
  if (zips.length !== 1) fail(`清单里 bootstrap 官方 ZIP 必须恰好 1 个，实际 ${zips.length}`)
  if (archives.length !== 1)
    fail(`清单里 bootstrap 的 .tar.zst 必须恰好 1 个，实际 ${archives.length}`)
  const version = zips[0].path.match(BOOTSTRAP_ZIP)[1]
  const match = archives[0].path.match(BOOTSTRAP_ARCHIVE)
  if (match[1] !== version)
    fail(`bootstrap 的 ZIP 与 .tar.zst 版本不一致：${version} / ${match[1]}`)
  if (match[2] !== archives[0].sha256.slice(0, 12)) {
    fail(`bootstrap 的 .tar.zst 文件名里的 sha12 与内容 sha256 不一致：${archives[0].path}`)
  }
  return { version, zip: zips[0], archive: archives[0] }
}

/** ccusage 归档：文件名是我们改名时定的（ccusage-linux-arm64-<版本>.tgz），版本从名字取。 */
export function ccusageFile(lock) {
  const matches = lock.files.filter((entry) => CCUSAGE.test(entry.path))
  if (matches.length !== 1) fail(`清单里 ccusage 归档必须恰好 1 个，实际 ${matches.length}`)
  return { version: matches[0].path.match(CCUSAGE)[1], entry: matches[0] }
}

/** libbun 分发目录：libbun/<版本>/<buildId>/，清单里只能有一组构建。 */
export function libbunDir(lock) {
  const entries = lockEntriesUnder(lock, 'libbun')
  if (entries.length === 0) fail('清单里没有 libbun 产物')
  const dirs = new Set(entries.map((entry) => entry.path.split('/').slice(0, 3).join('/')))
  if (dirs.size !== 1)
    fail(`清单里 libbun 只能有一组构建，实际 ${dirs.size} 组：${[...dirs].join('、')}`)
  const [dir] = dirs
  const [, version, buildId] = dir.split('/')
  if (!/^[0-9a-f]{12}$/.test(buildId ?? ''))
    fail(`libbun 目录里的 buildId 不是 12 位十六进制：${dir}`)
  return { dir, version, buildId, entries }
}

/** Meilisearch 产物目录：版本来自 deploy/meilisearch-android/version.txt，清单里必须有那两件。 */
export function meilisearchFiles(lock, version) {
  const dir = `meilisearch/${version}`
  const artifact = lockEntry(lock, dir + '/libmeilisearch.so')
  const buildInfo = lockEntry(lock, dir + '/build-info.json')
  if (!artifact) fail(`清单里没有 ${dir}/libmeilisearch.so（构建目录来自 version.txt：${version}）`)
  if (!buildInfo) fail(`清单里没有 ${dir}/build-info.json（install.mjs 需要它）`)
  return { dir, artifact, buildInfo }
}

/**
 * 兼容层预编译产物：一次构建一个目录 prebuilt/<标签>/，目录里是运行时文件名。
 * 清单里恒为这 2 条、同一个目录；重建就替换这 2 条，旧标签留在云盘不在清单。
 */
export function prebuiltFiles(lock) {
  const entries = lockEntriesUnder(lock, 'prebuilt')
  if (entries.length !== PREBUILT_NAMES.length) {
    fail(`清单里 prebuilt 必须恰好 ${PREBUILT_NAMES.length} 条，实际 ${entries.length}`)
  }
  const dirs = new Set(entries.map((entry) => entry.path.split('/').slice(0, 2).join('/')))
  if (dirs.size !== 1)
    fail(`清单里 prebuilt 只能有一个标签目录，实际 ${dirs.size} 个：${[...dirs].join('、')}`)
  const [dir] = dirs
  const label = dir.slice('prebuilt/'.length)
  const files = new Map()
  for (const name of PREBUILT_NAMES) {
    const entry = lockEntry(lock, dir + '/' + name)
    if (!entry) fail(`清单里缺少 ${dir}/${name}`)
    files.set(name, entry)
  }
  return { dir, label, files }
}

/**
 * 给这次构建分配一个 prebuilt 标签目录：<termux-exec 版本>-<termux-exec 提交>-termux-core-<版本>-<termux-core 提交>-<日期>[-序号]。
 *
 * 目标目录不存在 → 新建；存在且两件字节一致 → 复用（幂等）；存在但字节不同 → 取下一个序号。
 * 只看本地资产目录，不读云盘：云盘以已合并的 PR 为准。
 */
export function allocatePrebuiltLabel({ assetsDir, version, date, files }) {
  const base = `${version}-${date}`
  for (let serial = 1; serial <= 99; serial += 1) {
    const label = serial === 1 ? base : `${base}-${serial}`
    const dir = join(assetsDir, 'prebuilt', label)
    if (!existsSync(dir)) return { label, dir }
    const identical = files.every((file) => {
      const path = join(dir, file.name)
      return existsSync(path) && readFileSync(path).equals(file.data)
    })
    if (identical) return { label, dir }
  }
  fail(`prebuilt 标签用满 99 个序号：${base}（先清理 ${join(assetsDir, 'prebuilt')}）`)
}

/** 清单里某个单文件目录必须恰好一个文件（pi / tzdata 这类）。 */
export function singleFile(lock, dir) {
  const entries = lockEntriesUnder(lock, dir)
  if (entries.length !== 1) fail(`清单里 ${dir}/ 必须恰好 1 个文件，实际 ${entries.length}`)
  return entries[0]
}

/** vision 模型条目（空清单由调用方判断：构建与登记要求非空，运行树校验可空）。 */
export function visionModels(lock) {
  const entries = lockEntriesUnder(lock, 'vision')
  return entries.map((entry) => ({
    file: entry.path.split('/').pop(),
    path: entry.path,
    size: entry.size,
    sha256: entry.sha256,
  }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // 只读 CLI：其它模块（webapp 的产物完整性脚本）按锁文件取 deb 版本，跨模块只走子进程。
  const [command, file] = process.argv.slice(2)
  if (command === '--deb-version' && file) {
    const version = debVersion(file)
    if (!version) {
      console.error('无法从路径解析 deb 版本：' + file)
      process.exitCode = 1
    } else {
      console.log(version)
    }
  } else {
    console.error('usage: node deploy/android-runtime/build-lock.mjs --deb-version <path>')
    process.exitCode = 2
  }
}
