/**
 * 构建资产校验：官方 Termux bootstrap ZIP 的条目/权限/清单解析，以及资产目录逐文件校验。
 *
 * ZIP 只读中央目录与 SYMLINKS.txt，不解压；资产目录按 packages.lock.json 的清单逐文件校验
 * 大小与 sha256（清单只有一张表：一个条目一个文件），所有问题一次列全，避免"改一个再跑一次"。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

// 引擎安装目录的属主是 daemon；跨模块只走子进程 CLI（不 import）。
const runtimeCatalogCli = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../daemon/scripts/print-runtime-catalog.mjs',
)
const ENGINE_INSTALL_CATALOG = JSON.parse(
  execFileSync(process.execPath, [runtimeCatalogCli], { encoding: 'utf8' }),
).catalog

import { fail, REMOTE_ASSETS_DIR, REPO_ROOT } from './build-common.mjs'
import { verifyBootstrapAlignment } from './build-elf.mjs'
import {
  bootstrapFiles,
  ccusageFile,
  debPackageName,
  libbunDir,
  lockEntriesUnder,
  meilisearchFiles,
  prebuiltFiles,
  sha256File,
  singleFile,
  visionModels,
} from './build-lock.mjs'

/**
 * 读 zip 的中央目录，返回 名称 → unix 权限位（来自 external attributes）。
 *
 * bootstrap 是 Termux 官方产物（3.7k 条目、33 MB），只用来做构建期校验：
 * 必需条目、权限位、路径不带 ..，不在这里解压。
 */
export function readZipEntryTable(buffer) {
  let eocd = -1
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65557); index--) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index
      break
    }
  }
  if (eocd < 0) fail('bootstrap zip 里找不到 EOCD（不是合法 zip）')
  const count = buffer.readUInt16LE(eocd + 10)
  const offset = buffer.readUInt32LE(eocd + 16)
  const entries = new Map()
  let cursor = offset
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      fail('bootstrap zip 中央目录损坏（第 ' + index + ' 条）')
    }
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const external = buffer.readUInt32LE(cursor + 38)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    entries.set(name, {
      mode: (external >>> 16) & 0o7777,
      method,
      compressedSize,
      uncompressedSize,
      localOffset,
      directory: name.endsWith('/'),
    })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

/** 名称 → unix 权限位；构建期校验只需要权限位。 */
export function readZipEntries(buffer) {
  const entries = new Map()
  for (const [name, info] of readZipEntryTable(buffer)) entries.set(name, info.mode)
  return entries
}

/**
 * 读 zip 里单个条目的内容（bootstrap 里只有 SYMLINKS.txt 需要读，几百 KB）。
 *
 * 这里不引第三方解压库：中央目录给出压缩方法、大小和本地头偏移，stored 直接切片，
 * deflate 用内置 zlib。只支持普通 zip（bootstrap 不会用 ZIP64）。
 */
export function readZipEntryText(buffer, name) {
  const info = readZipEntryTable(buffer).get(name)
  if (!info) fail('bootstrap zip 缺少条目：' + name)
  if (buffer.readUInt32LE(info.localOffset) !== 0x04034b50)
    fail('bootstrap zip 本地头损坏：' + name)
  const localNameLength = buffer.readUInt16LE(info.localOffset + 26)
  const localExtraLength = buffer.readUInt16LE(info.localOffset + 28)
  const start = info.localOffset + 30 + localNameLength + localExtraLength
  const data = buffer.subarray(start, start + info.compressedSize)
  const content = info.method === 0 ? Buffer.from(data) : inflateRawSync(data)
  if (content.length !== info.uncompressedSize) fail('bootstrap zip 条目大小不符：' + name)
  return content
}

/** SYMLINKS.txt 每行是 "target←link"（link 相对 prefix，可能带 ./）。 */
export function parseSymlinkList(text) {
  const links = []
  for (const line of text.split('\n')) {
    const separator = line.indexOf('\u2190')
    if (separator <= 0) continue
    const target = line.slice(0, separator)
    let link = line.slice(separator + 1)
    if (link.startsWith('./')) link = link.slice(2)
    if (!link) continue
    links.push({ path: link, target })
  }
  return links
}

/** 关键条目的判定：命令、库、链接、证书、软件源公钥。运行时启动自检就查这一组。 */
export function isCriticalBootstrapPath(name) {
  return (
    name.startsWith('bin/') ||
    name.startsWith('lib/') ||
    name.startsWith('libexec/') ||
    name === 'etc/tls/cert.pem' ||
    name === 'etc/apt/sources.list' ||
    name.startsWith('share/termux-keyring/') ||
    name.startsWith('etc/apt/trusted.gpg.d/')
  )
}

/**
 * 启动自检清单 = bootstrap 里的关键文件 + 关键目录下的链接 + 没有任何文件的空目录。
 *
 * 文件只查"在不在、是不是空"，不比对大小/哈希：用户用 pkg upgrade 升过的基础包不能被当成损坏。
 * 空目录必须单列：没有文件路径隐含它（apt.conf.d、var/lib/dpkg/updates 等），
 * 打包丢了目录条目时文件检查发现不了，apt 会在每次使用时整组报错。
 */
export function buildBootstrapCheckList(zipPath) {
  const buffer = readFileSync(zipPath)
  const entries = readZipEntries(buffer)
  const names = [...entries.keys()]
  const files = names.filter((name) => !name.endsWith('/')).filter(isCriticalBootstrapPath)
  const links = parseSymlinkList(readZipEntryText(buffer, 'SYMLINKS.txt').toString('utf8'))
    .map((link) => link.path)
    .filter(isCriticalBootstrapPath)
  const emptyDirs = names
    .filter((name) => name.endsWith('/'))
    .filter((dir) => !names.some((name) => !name.endsWith('/') && name.startsWith(dir)))
  return [...new Set([...files, ...links, ...emptyDirs])].sort()
}

export function verifyBootstrapZip({ path }) {
  const entries = readZipEntries(readFileSync(path))
  const required = ['SYMLINKS.txt', 'bin/bash', 'bin/apt', 'bin/dpkg']
  for (const name of required) {
    if (!entries.has(name)) fail('bootstrap zip 缺少必需条目：' + name)
  }
  for (const name of entries.keys()) {
    if (name.startsWith('/') || name.split('/').includes('..')) {
      fail('bootstrap zip 里有非法路径：' + name)
    }
  }
  const bashMode = entries.get('bin/bash')
  if ((bashMode & 0o100) === 0)
    fail('bootstrap zip 里 bin/bash 没有可执行位（mode ' + bashMode.toString(8) + '）')
  // 解包时按这份清单设可执行位：bootstra 里 apt methods、gawk 插件等大量文件不在 bin/ 下，
  // 只按目录猜会把它们设成 0600，apt 拉 https 时直接 Permission denied。
  const executables = [...entries.entries()]
    .filter(([name, mode]) => !name.endsWith('/') && (mode & 0o111) !== 0)
    .map(([name]) => name)
    .sort()
  return { entries: entries.size, executables }
}

/**
 * 按清单校验本地资产目录，返回解包/安装要用的绝对路径。所有问题一次列全。
 *
 * 逐文件那部分只有一份逻辑：清单里的每个文件都在、大小和 sha256 都对。分类只是"这一组文件
 * 怎么用"，不再各自写一遍路径拼装与校验。
 */
export function verifyAssets({ assetsDir, lock }) {
  const problems = []
  const resolved = new Map()
  for (const entry of lock.files) {
    const path = join(assetsDir, entry.path)
    if (!existsSync(path)) {
      problems.push(`缺少文件：${entry.path}`)
      continue
    }
    const size = statSync(path).size
    if (size !== entry.size) {
      problems.push(`大小不符：${entry.path} 期望 ${entry.size} 实际 ${size}`)
      continue
    }
    const digest = sha256File(path)
    if (digest !== entry.sha256) {
      problems.push(`sha256 不符：${entry.path}`)
      continue
    }
    resolved.set(entry.path, path)
  }

  const pick = (prefix) =>
    lockEntriesUnder(lock, prefix).map((entry) => {
      const path = resolved.get(entry.path)
      return path ? { ...entry, path } : null
    })

  const debs = pick('debs')
    .filter(Boolean)
    .map((entry) => ({ ...entry, package: debPackageName(entry.path) }))
  const sysrootDebs = pick('sysroot').filter(Boolean)

  const piPath = resolved.get(singleFile(lock, 'pi').path)
  const tzdataPath = resolved.get(singleFile(lock, 'tzdata').path)

  const ccusage = ccusageFile(lock)
  const ccusagePath = resolved.get(ccusage.entry.path)
  const catalogVersion = ENGINE_INSTALL_CATALOG.ccusage?.version?.default
  if (catalogVersion !== ccusage.version) {
    problems.push(
      `ccusage 版本与安装目录不一致：清单 ${ccusage.version}，catalog ${catalogVersion}`,
    )
  }

  const meiliVersion = readFileSync(
    join(REPO_ROOT, 'deploy/meilisearch-android/version.txt'),
    'utf8',
  ).trim()
  const meili = meilisearchFiles(lock, meiliVersion)
  const meiliArtifact = resolved.get(meili.artifact.path)

  const libbun = libbunDir(lock)
  const libbunAbsoluteDir = join(assetsDir, libbun.dir)
  const libbunManifest = libbun.dir + '/MANIFEST.json'
  if (!resolved.has(libbunManifest)) {
    problems.push(`缺少 libbun 清单：${libbunManifest}（install.mjs 需要它）`)
  } else {
    const manifest = JSON.parse(readFileSync(resolved.get(libbunManifest), 'utf8'))
    if (manifest.canary !== false) {
      problems.push(`libbun MANIFEST.json 的 canary 应为 false，实际 ${manifest.canary}`)
    }
    if (manifest.buildId !== libbun.buildId) {
      problems.push(
        `libbun MANIFEST.json 的 buildId ${manifest.buildId} 与目录 ${libbun.buildId} 不一致`,
      )
    }
  }

  // 兼容层产物：清单结构（恒 2 条、同一个标签）由 prebuiltFiles 校验，文件本身由上面的通用循环校验，
  // 这里只把目录交出去，装进运行树时用目录里的运行时名。
  const prebuilt = prebuiltFiles(lock)
  const prebuiltDir = join(assetsDir, prebuilt.dir)

  const models = visionModels(lock)
  if (models.length === 0) problems.push('清单里没有 vision 模型')
  // installVisionModels 直接按绝对路径拷贝模型。
  for (const model of models) model.path = resolved.get(model.path) ?? model.path

  const bootstrap = bootstrapFiles(lock)
  const bootstrapPath = resolved.get(bootstrap.zip.path)
  const bootstrapArchivePath = resolved.get(bootstrap.archive.path)
  let bootstrapCheckList = []
  if (bootstrapPath) {
    // 官方 ZIP 只做输入校验（含 SYMLINKS.txt 存在性）；APK 里放的是构建期转好的 .tar.zst，
    // 权限位与软链都在 tar 条目里，不再需要从 zip 导出可执行清单。
    verifyBootstrapZip({ path: bootstrapPath })
    bootstrapCheckList = buildBootstrapCheckList(bootstrapPath)
    problems.push(...verifyBootstrapAlignment({ zipPath: bootstrapPath }))
  }

  if (problems.length > 0) {
    fail(
      [
        `本地资产目录不完整：${assetsDir}`,
        ...problems.map((problem) => `  - ${problem}`),
        '',
        '准备方式见 deploy/android-runtime/README.md；从云盘补件：',
        '  node deploy/ci/check-cloud-assets.mjs --pull',
        '  （清单要求、云盘缺的文件会在那里点名；本地 sha256 不符时删掉对应文件再拉）',
      ].join('\n'),
    )
  }
  return {
    debs,
    sysrootDebs,
    piPath,
    ccusagePath,
    tzdataPath,
    meiliArtifact,
    libbunDir: libbunAbsoluteDir,
    prebuiltDir,
    visionModels: models,
    bootstrapPath,
    bootstrapArchivePath,
    bootstrapArchiveSize: bootstrap.archive.size,
    bootstrapVersion: bootstrap.version,
    bootstrapCheckList,
  }
}
