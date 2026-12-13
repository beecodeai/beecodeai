import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 锁文件解析器在 deploy；跨模块只走 CLI（不 import）。
// 从当前目录向上找仓库根：单测会把本模块加载进非 file: 的 import.meta.url 环境，不能用模块 URL 定位。
function buildLockCli() {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const candidate = join(dir, 'deploy/android-runtime/build-lock.mjs')
    if (existsSync(candidate)) return candidate
    if (dirname(dir) === dir) throw new Error('找不到 deploy/android-runtime/build-lock.mjs')
  }
}
function debVersion(file) {
  return execFileSync(process.execPath, [buildLockCli(), '--deb-version', file], {
    encoding: 'utf8',
  }).trim()
}

/** 默认的 lock 位置；单测环境 import.meta.url 不是 file: 时会显式传 lockPath。 */
function defaultLockPath() {
  return fileURLToPath(new URL('../../deploy/android-runtime/packages.lock.json', import.meta.url))
}

/**
 * 生成 <runtimeRoot>/integrity.json：启动自愈用的"必需集"。
 *
 * 它只是"启动时要检查哪些文件/链接"的策略表，不是安装成员表——安装成员由 tar.zst 自带。
 * 文件带 size/sha256，链接带 target；可执行位不用登记，tar 条目里已经有。
 *
 * 维护这一份的人要知道：加一个"缺了首启就起不来"的文件时，把它加进 integrityFiles()；
 * 首启必需的整目录（server/dist、daemon、server/drizzle、db）自动全收。
 */

/** libicu 版本从清单里 libicu 那条的版本段取；调用时读，导入本脚本不应产生文件系统依赖。 */
function libicuVersion(lockPath) {
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  const entry = lock.files?.find((item) => item.path.startsWith('debs/libicu_'))
  const version = entry ? debVersion(entry.path) : null
  if (!version) throw new Error('packages.lock.json 里找不到 libicu')
  return version
}

function integrityFiles(lockPath) {
  const version = libicuVersion(lockPath)
  return [
    'usr/bin/bun',
    // 原生 postgres 已随 PGlite 迁移下线（db/pglite.wasm），不再进运行树，也不该在启动必需集里。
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
  ]
}

/** 必需库的 soname 链接；只写 size/sha 恢复不了链接，必须显式登记 target。 */
function integrityLinks(lockPath) {
  const major = libicuVersion(lockPath).split('.')[0]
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

/** 遍历运行树里的普通文件，返回相对路径（跳过链接与隐藏文件：隐藏文件不是启动资产）。 */
function walkFiles(dir, rel = '') {
  const output = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const relativePath = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) output.push(...walkFiles(join(dir, entry.name), relativePath))
    else if (entry.isFile()) output.push(relativePath)
  }
  return output
}

/** 整目录进「启动必需集」的路径前缀：缺一个首启就起不来，不逐个登记。 */
const REQUIRED_DIRECTORIES = ['server/dist/', 'daemon/', 'server/drizzle/', 'db/']

/** 写入 <runtimeRoot>/integrity.json，返回写入的内容。 */
export function writeRuntimeIntegrity({ runtimeRoot, lockPath = defaultLockPath() }) {
  const filePaths = new Set(integrityFiles(lockPath))
  for (const path of walkFiles(runtimeRoot)) {
    if (REQUIRED_DIRECTORIES.some((prefix) => path.startsWith(prefix))) filePaths.add(path)
  }

  const files = [...filePaths].map((path) => {
    const absolute = join(runtimeRoot, path)
    const buffer = readFileSync(absolute)
    return { path, size: buffer.length, sha256: sha256(buffer) }
  })
  const links = integrityLinks(lockPath).map((path) => {
    const absolute = join(runtimeRoot, path)
    const info = lstatSync(absolute, { throwIfNoEntry: false })
    if (!info?.isSymbolicLink()) {
      throw new Error(`integrity 清单里的链接在运行树里不存在：${path}`)
    }
    return { path, target: readlinkSync(absolute) }
  })

  const payload = { version: 1, files, links }
  writeFileSync(join(runtimeRoot, 'integrity.json'), `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

function arg(argv, name) {
  const index = argv.indexOf(name)
  if (index < 0 || !argv[index + 1]) throw new Error(`missing ${name}`)
  return argv[index + 1]
}

function main() {
  const runtimeRoot = arg(process.argv.slice(2), '--runtime')
  const payload = writeRuntimeIntegrity({ runtimeRoot })
  console.log(`integrity files=${payload.files.length} links=${payload.links.length}`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main()
