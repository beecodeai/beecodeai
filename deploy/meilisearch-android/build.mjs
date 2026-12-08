#!/usr/bin/env node
/**
 * 构建手机服务端内置的 Meilisearch（aarch64-linux-android，bionic）。
 *
 * 为什么自建：官方 linux-aarch64 包 334.6 MiB，其中约 269 MiB 是日文 UniDic / 韩文 ko-dic
 * 词典（默认 feature `all-tokenizations`）。我们只用中文，裁掉后约 46 MiB。
 * 详见同目录 README.md。
 *
 * 产物是共享库（不是原生二进制）：App 的 :search 受管进程 System.load 它，整条 server 跑在
 * 该进程里，不再有会被幽灵进程清理干掉的子进程。
 *
 * 不改上游源码：只用官方支持的 `--no-default-features --features chinese` 和标准 cargo
 * 参数；构建侧只有两处处理——NDK 缺 libgcc 时的链接垫片（android-link.sh），以及把 embed/
 * 复制到解包源码旁并复用上游 Cargo.lock（不复用会依赖漂移，milli 直接编不过）。
 *
 * 用法：node deploy/meilisearch-android/build.mjs [--output <dir>] [--force]
 */

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')

/** 本项目只在 NDK 27 上验证过真机产物；换大版本要先改这里并在手机上跑通。 */
export const NDK_MAJOR = 27
export const TARGET = 'aarch64-linux-android'
export const API_LEVEL = 24
export const FEATURES = ['--no-default-features', '--features', 'chinese']
/** 护栏：strip 后超过这个体积说明上游又往默认构建里塞了词典，构建必须失败。 */
export const MAX_STRIPPED_BYTES = 70 * 1024 * 1024
/** 产物是共享库（整条 server 编进 .so，由 ART 的 :search 进程 System.load）。 */
export const ARTIFACT_NAME = 'libmeilisearch.so'
/** 仓库里的 JNI 包装 crate；构建时复制到缓存目录并把 __MEILI_SRC__ 换成解包源码路径。 */
export const EMBED_DIR = 'embed'
export const EMBED_CRATE_NAME = 'meilisearch_embed'
export const BUILD_INFO_NAME = 'build-info.json'
/** 产物复用签名的结构版本；改签名口径时加一，旧产物自动失效。 */
export const SIGNATURE_VERSION = 2

/**
 * 16 KB 页设备要求原生程序 LOAD 段按 0x4000 对齐，否则 linkerl 会拒绝加载。
 * 链接参数必须进产物复用签名：否则旧的 4 KB 产物会被静默复用。
 */
export const PAGE_SIZE_LINK_ARG = '-C link-arg=-Wl,-z,max-page-size=16384'

export const sourceUrl = (version) =>
  `https://github.com/meilisearch/meilisearch/archive/refs/tags/${version}.tar.gz`

export class BuildError extends Error {}

function fail(message) {
  throw new BuildError(message)
}

function log(message) {
  console.log(`[meilisearch-android] ${message}`)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.error) fail(`无法执行 ${command}：${result.error.message}`)
  if (result.status !== 0) fail(`命令失败（exit ${result.status}）：${command} ${args.join(' ')}`)
}

/** readelf 的输出随 locale 变（"机器" vs "Machine"），统一用 C locale 拿稳定输出。 */
function capture(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } })
  if (result.error) fail(`无法执行 ${command}：${result.error.message}`)
  if (result.status !== 0) fail(`命令失败（exit ${result.status}）：${command} ${args.join(' ')}`)
  return result.stdout
}

/** 读取 version.txt：只接受 `vX.Y.Z`，空文件或格式错误直接失败。 */
export function parsePinnedVersion(text) {
  const version = text.trim()
  if (!/^v\d+\.\d+\.\d+$/.test(version)) {
    fail(`version.txt 里的版本非法：${JSON.stringify(version)}（期望 vX.Y.Z）`)
  }
  return version
}

export function parseArgs(argv) {
  const options = { output: undefined, force: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--force') {
      options.force = true
      continue
    }
    if (arg === '--output') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) fail('--output 需要一个目录')
      options.output = resolve(value)
      index += 1
      continue
    }
    fail(`未知参数：${arg}`)
  }
  return options
}

/** 从 source.properties 读 Pkg.Revision（例如 27.1.12297006）。 */
export function parseNdkRevision(sourceProperties) {
  const match = /^Pkg\.Revision\s*=\s*(\S+)/m.exec(sourceProperties)
  return match?.[1]
}

export function ndkMajor(revision) {
  return Number.parseInt(revision.split('.')[0], 10)
}

function compareRevision(left, right) {
  const leftParts = left.split('.').map(Number)
  const rightParts = right.split('.').map(Number)
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const diff = (leftParts[index] ?? 0) - (rightParts[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * 在候选 NDK 里挑主版本为 NDK_MAJOR 的那个（多个补丁版本取最高）。
 * 不自动放宽大版本：开发机装了 NDK 29 时会静默换工具链，产出和 CI 不一致，
 * 而且往往到链接或运行时才暴露。
 */
export function pickNdk(entries) {
  return entries
    .filter((entry) => ndkMajor(entry.revision) === NDK_MAJOR)
    .sort((left, right) => compareRevision(right.revision, left.revision))[0]
}

/**
 * 产物复用签名：只按 version.txt 判断的话，换了 NDK 补丁版本或上游 tarball 变了会静默
 * 复用旧产物——那正是这个脚本最容易骗人的地方。
 */
export function buildSignature(input) {
  return {
    signatureVersion: SIGNATURE_VERSION,
    version: input.version,
    sourceSha256: input.sourceSha256,
    ndkRevision: input.ndkRevision,
    rustChannel: input.rustChannel,
    target: TARGET,
    apiLevel: API_LEVEL,
    features: FEATURES,
    rustLinkFlags: PAGE_SIZE_LINK_ARG,
  }
}

export function needsRebuild({ force, outputExists, previousBuildInfo, signature }) {
  if (force) return true
  if (!outputExists) return true
  // build-info.json 里除签名还有体积、sha256、构建时间；只比 signature 字段，
  // 否则每次都会因为那些字段不同而重编（复用分支变成死代码）。
  if (!previousBuildInfo?.signature) return true
  return JSON.stringify(previousBuildInfo.signature) !== JSON.stringify(signature)
}

/** 校验产物的静态属性；构建机跑不了 aarch64，只能做到这里，真机验证在 44509。 */
export function verifyArtifactFacts(facts) {
  const problems = []
  if (!/AArch64/i.test(facts.machine)) problems.push(`machine 不是 AArch64：${facts.machine}`)
  if (!/DYN/i.test(facts.elfType)) problems.push(`不是 DYN（PIE 可执行 / 共享库）：${facts.elfType}`)
  // 可执行文件必须有 linker64；共享库没有 PT_INTERP，interpreter 为空才是对的。
  if (facts.interpreter !== '/system/bin/linker64' && facts.interpreter !== '') {
    problems.push(`interpreter 既不是 /system/bin/linker64 也不是空：${facts.interpreter}`)
  }
  const allowed = new Set(['libdl.so', 'libm.so', 'libc.so'])
  const unexpected = facts.needed.filter((name) => !allowed.has(name))
  if (unexpected.length > 0) problems.push(`依赖了 bionic 之外的库：${unexpected.join(', ')}`)
  if (facts.sizeBytes > MAX_STRIPPED_BYTES) {
    problems.push(
      `strip 后 ${formatBytes(facts.sizeBytes)} 超过护栏 ${formatBytes(MAX_STRIPPED_BYTES)}`,
    )
  }
  if (!facts.hasVersionString) problems.push(`二进制里找不到版本串 ${facts.version}`)
  // 16 KB 页：所有 LOAD 段必须 0x4000 对齐；没有 LOAD 段说明 readelf 解析失败，同样要报。
  if (facts.loadAligns.length === 0) problems.push('没有解析到 LOAD 段（无法确认 16 KB 对齐）')
  const misaligned = facts.loadAligns.filter((align) => align < 0x4000)
  if (misaligned.length > 0) {
    problems.push(`LOAD 段没有 16 KB 对齐：${misaligned.map((align) => '0x' + align.toString(16)).join(', ')}`)
  }
  return problems
}

function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function resolveNdk() {
  const candidates = []
  const explicit = process.env.ANDROID_NDK_HOME
  if (explicit) {
    const revision = parseNdkRevision(readFileSync(join(explicit, 'source.properties'), 'utf8'))
    if (!revision) fail(`ANDROID_NDK_HOME 指向的目录没有 Pkg.Revision：${explicit}`)
    candidates.push({ path: resolve(explicit), revision })
  }
  const androidHome = process.env.ANDROID_HOME
  if (androidHome) {
    const ndkRoot = join(androidHome, 'ndk')
    if (existsSync(ndkRoot)) {
      for (const name of readdirSync(ndkRoot)) {
        const path = join(ndkRoot, name)
        const propertiesPath = join(path, 'source.properties')
        if (!existsSync(propertiesPath)) continue
        const revision = parseNdkRevision(readFileSync(propertiesPath, 'utf8'))
        if (revision) candidates.push({ path, revision })
      }
    }
  }
  if (candidates.length === 0) {
    fail('找不到 Android NDK：设置 ANDROID_NDK_HOME，或把 NDK 放在 ANDROID_HOME/ndk/<版本> 下')
  }
  const picked = pickNdk(candidates)
  if (!picked) {
    const seen = candidates.map((entry) => entry.revision).join(', ')
    fail(
      `需要 NDK ${NDK_MAJOR}.x（本项目只在这个大版本验证过），当前只有：${seen}。` +
        '要换大版本，先改 deploy/meilisearch-android/build.mjs 的 NDK_MAJOR，并在手机上跑通再提交。',
    )
  }
  return picked
}

function hostTag() {
  if (process.arch === 'x64') return 'linux-x86_64'
  if (process.arch === 'arm64') return 'linux-aarch64'
  fail(`不支持的构建机架构：${process.arch}（只支持 linux-x86_64 / linux-aarch64）`)
}

function ensureSource({ version, tarballPath, sourceDir }) {
  if (!existsSync(tarballPath)) {
    log(`下载源码：${sourceUrl(version)}`)
    const partial = `${tarballPath}.part`
    run('curl', ['-fsSL', '--retry', '3', '-o', partial, sourceUrl(version)])
    renameSync(partial, tarballPath)
  }
  if (!existsSync(join(sourceDir, 'crates', 'meilisearch'))) {
    log('解包源码')
    rmSync(sourceDir, { recursive: true, force: true })
    mkdirSync(sourceDir, { recursive: true })
    run('tar', ['-xzf', tarballPath, '-C', sourceDir, '--strip-components=1'])
  }
}

function parseRustChannel(text) {
  const match = /^channel\s*=\s*"([^"]+)"/m.exec(text)
  if (!match) fail('源码的 rust-toolchain.toml 里没有 channel')
  return match[1]
}

function inspectArtifact({ binaryPath, buffer, version, ndkBin }) {
  const header = capture(join(ndkBin, 'llvm-readelf'), ['-h', binaryPath])
  const programHeaders = capture(join(ndkBin, 'llvm-readelf'), ['-l', binaryPath])
  const dynamic = capture(join(ndkBin, 'llvm-readelf'), ['-d', binaryPath])
  return {
    machine: /Machine:\s*(.+)/.exec(header)?.[1]?.trim() ?? '',
    elfType: /Type:\s*(.+)/.exec(header)?.[1]?.trim() ?? '',
    interpreter: /\[Requesting program interpreter: ([^\]]+)\]/.exec(programHeaders)?.[1] ?? '',
    loadAligns: [...programHeaders.matchAll(/^\s*LOAD\s+.*\s(0x[0-9a-f]+)\s*$/gm)].map((match) =>
      Number.parseInt(match[1], 16),
    ),
    needed: [...dynamic.matchAll(/\(NEEDED\)[^[]*\[([^\]]+)\]/g)].map((match) => match[1]),
    sizeBytes: buffer.length,
    version,
    hasVersionString: buffer.includes(Buffer.from(version.replace(/^v/, ''))),
  }
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const version = parsePinnedVersion(readFileSync(join(HERE, 'version.txt'), 'utf8'))
  const ndk = resolveNdk()
  const cacheDir = join(REPO_ROOT, 'tmp', 'meilisearch-android', version)
  const sourceDir = join(cacheDir, 'src')
  const tarballPath = join(cacheDir, `${version}.tar.gz`)
  const ndkBin = join(ndk.path, 'toolchains', 'llvm', 'prebuilt', hostTag(), 'bin')
  const outputDir = options.output ?? join(HERE, 'build', version)
  const binaryPath = join(outputDir, ARTIFACT_NAME)
  const buildInfoPath = join(outputDir, BUILD_INFO_NAME)

  mkdirSync(cacheDir, { recursive: true })
  ensureSource({ version, tarballPath, sourceDir })
  const tarballSha = sha256(readFileSync(tarballPath))
  const rustChannel = parseRustChannel(readFileSync(join(sourceDir, 'rust-toolchain.toml'), 'utf8'))
  const next = buildSignature({
    version,
    sourceSha256: tarballSha,
    ndkRevision: ndk.revision,
    rustChannel,
  })
  const previousBuildInfo = readJsonIfExists(buildInfoPath)
  const reuse = !needsRebuild({
    force: options.force,
    outputExists: existsSync(binaryPath),
    previousBuildInfo,
    signature: next,
  })
  if (reuse) {
    log(`复用已有产物（签名一致）：${binaryPath}`)
    log(`sha256：${sha256(readFileSync(binaryPath))}`)
    return
  }

  log(`版本 ${version}，NDK ${ndk.revision}，rust ${rustChannel}`)
  run('rustup', ['target', 'add', '--toolchain', rustChannel, TARGET])

  const stubDir = join(cacheDir, 'libgcc-stub')
  mkdirSync(stubDir, { recursive: true })
  if (!existsSync(join(stubDir, 'libgcc.a'))) {
    run(join(ndkBin, 'llvm-ar'), ['rcs', join(stubDir, 'libgcc.a')])
  }
  const linker = join(cacheDir, 'android-link.sh')
  copyFileSync(join(HERE, 'android-link.sh'), linker)
  chmodSync(linker, 0o755)

  // 把仓库里的 JNI 包装 crate 复制到缓存目录：Cargo.toml 指向解包源码，并复用上游 Cargo.lock。
  // 不复制锁文件的话依赖会漂移，milli 直接编不过（实测：SmartString 未实现 Serialize）。
  const embedDir = join(cacheDir, EMBED_DIR)
  rmSync(embedDir, { recursive: true, force: true })
  mkdirSync(join(embedDir, 'src'), { recursive: true })
  copyFileSync(join(HERE, EMBED_DIR, 'src', 'lib.rs'), join(embedDir, 'src', 'lib.rs'))
  writeFileSync(
    join(embedDir, 'Cargo.toml'),
    readFileSync(join(HERE, EMBED_DIR, 'Cargo.toml.in'), 'utf8').replaceAll('__MEILI_SRC__', sourceDir),
  )
  copyFileSync(join(sourceDir, 'Cargo.lock'), join(embedDir, 'Cargo.lock'))

  const clang = join(ndkBin, `aarch64-linux-android${API_LEVEL}-clang`)
  // 显式指定上游 toolchain：embed 目录不在上游仓库里，不会自动读它的 rust-toolchain.toml，
  // 落到开发机默认 rustc 会编不过（实测 1.89 时 roaring 要求 1.90+）。
  run('cargo', [`+${rustChannel}`, 'build', '--release', '--manifest-path', join(embedDir, 'Cargo.toml'), '--target', TARGET], {
    cwd: embedDir,
    env: {
      ...process.env,
      ANDROID_NDK_HOME: ndk.path,
      MEILI_ANDROID_CLANG: clang,
      MEILI_ANDROID_LIBGCC_STUB: stubDir,
      CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER: linker,
      CARGO_TARGET_DIR: join(cacheDir, 'target'),
      // 16 KB 页对齐（见 PAGE_SIZE_LINK_ARG）；保留调用方已有的 RUSTFLAGS。
      RUSTFLAGS: [process.env.RUSTFLAGS, PAGE_SIZE_LINK_ARG].filter(Boolean).join(' '),
      CC_aarch64_linux_android: clang,
      CXX_aarch64_linux_android: join(ndkBin, `aarch64-linux-android${API_LEVEL}-clang++`),
      AR_aarch64_linux_android: join(ndkBin, 'llvm-ar'),
    },
  })

  const built = join(cacheDir, 'target', TARGET, 'release', `lib${EMBED_CRATE_NAME}.so`)
  if (!existsSync(built)) fail(`cargo 没有产出预期文件：${built}`)
  mkdirSync(outputDir, { recursive: true })
  copyFileSync(built, binaryPath)
  run(join(ndkBin, 'llvm-strip'), ['--strip-all', binaryPath])

  const buffer = readFileSync(binaryPath)
  const problems = verifyArtifactFacts(
    inspectArtifact({ binaryPath, buffer, version, ndkBin }),
  )
  if (problems.length > 0) {
    rmSync(binaryPath, { force: true })
    fail(`产物校验不通过：\n  - ${problems.join('\n  - ')}`)
  }

  const gzipBytes = gzipSync(buffer, { level: 9 }).length
  const buildInfo = {
    signature: next,
    sizeBytes: buffer.length,
    gzipBytes,
    sha256: sha256(buffer),
    builtAt: new Date().toISOString(),
  }
  writeFileSync(buildInfoPath, `${JSON.stringify(buildInfo, null, 2)}\n`)
  log(`产物：${binaryPath}`)
  log(`大小：${formatBytes(buffer.length)}（strip 后）`)
  log(`sha256：${buildInfo.sha256}`)
  log(`gzip 估算：${formatBytes(gzipBytes)}（近似 aapt2 的 deflate，仅估算，不是真 APK 增量）`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    if (error instanceof BuildError) {
      console.error(`[meilisearch-android] 失败：${error.message}`)
      process.exit(1)
    }
    throw error
  }
}
