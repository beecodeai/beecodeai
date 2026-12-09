import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { homedir, tmpdir } from 'node:os'
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ENGINE_INSTALL_CATALOG } from '../../daemon/src/runtime/engine-install-catalog.js'

/**
 * 手机服务端版 APK 的运行时产物拼装。
 *
 * 产物目录 `webapp/android/app/src/server/assets/runtime` 被 gitignore，由本脚本生成：
 *
 *   usr/    Termux aarch64 包（离线 deb 归档解包 + patchelf 重写 RUNPATH）
 *   pi/     Pi 运行时 node_modules（离线归档）
 *   server/ 本仓库 server 构建产物 + drizzle 迁移
 *   web/    本仓库 webapp 构建产物
 *   daemon/ 本仓库 daemon 的 JS bundle（由 usr/bin/bun 执行）
 *
 * 第三方产物（deb 包、Pi 归档、Meilisearch 二进制、ccusage 归档）不入库：放中国移动云盘
 * `/构建依赖/beecodeai/android-runtime/`，逐文件存放；同步到本机全局缓存后直接用于构建
 * （默认就读这个目录，`--assets-dir` 只用于覆盖）。
 * 具体清单与校验值见同目录 packages.lock.json，准备步骤见 README.md。
 *
 * 为什么要这个脚本：这份产物以前是手工拼的快照，主干加迁移后不会更新（0014 缺失）、
 * adb 及其依赖从未放进去、清单只能靠手改。现在每次构建都从当次主干产物重新叠加，
 * 最后把运行树打成一个 tar.zst（目录/权限/链接随条目走，不再维护安装清单）。
 */

export class RuntimeBuildError extends Error {}

const HERE = dirname(fileURLToPath(import.meta.url))
const VISION_SOURCE_DIR = join(HERE, 'vision')
const BROWSER_SOURCE_DIR = join(HERE, 'browser')
/** 虚拟屏幕 CLI（Node）与虚拟屏幕服务（Java，编成 screen-service.jar）。 */
const SCREEN_SOURCE_DIR = join(HERE, 'screen')
/** 元素树：DisplayDump 的 Java 源码与只用于编译期的 uiautomator stub。 */
const VTREE_SOURCE_DIR = join(HERE, 'vision/vtree')
/** 兼容层源码与预编译产物（构建不需要 NDK：产物随仓库提交，重建用 native/build-termux-exec.mjs）。 */
const NATIVE_SOURCE_DIR = join(HERE, 'native')
const REPO_ROOT = resolve(HERE, '../..')
/** App 侧 jar 产物目录：被 webapp/android/.gitignore 忽略，每次构建重新生成，不入库。 */
const APP_ANDROID_ASSETS_DIR = join(REPO_ROOT, 'webapp/android/app/src/server/assets/android')

/** Termux 包里的链接大量写成这个假前缀；装进 App 私有目录后要改成相对路径。 */
const TERMUX_PREFIX = '/data/data/com.termux/files/usr/'

/** 中国移动云盘上的固定位置，只用于错误提示与文档对齐。 */
export const REMOTE_ASSETS_DIR = '/构建依赖/beecodeai/android-runtime'
/** 本机全局缓存：同一台机器上的工作区共用，避免每次构建重复下载。 */
export const DEFAULT_ASSETS_DIR = join(homedir(), '.cache/beecodeai/android-runtime')
/** 解包缓存的全局位置（prefix / sysroot）：同一台机器上的工作区共用，换工作区不用重新解包。 */
export const DEFAULT_BUILD_CACHE_DIR = join(homedir(), '.cache/beecodeai/android-runtime-build')

/**
 * 解包缓存的布局版本：发布后的目录内容变化时递增（例如把补链从发布后挪到发布前），
 * 旧缓存自然失效，不会被新逻辑复用。
 */
const CACHE_LAYOUT_VERSION = 'v2'

/** sysroot 的 /etc 模板（仓库内文件，和 deb 一起决定缓存键，见 sysrootTemplatesFingerprint）。 */
const SYSROOT_TEMPLATES = ['nsswitch.conf', 'hosts', 'passwd', 'group']

/**
 * 必须存在的运行时可执行文件：少一个就说明归档或依赖没准备全。
 *
 * 注意：软链（如 `usr/bin/env` → coreutils）不在这个清单里——它由 `materializePrefixLinks`
 * 在构建期物化进运行树、随 tar 一起进包。这类条目在 `verifyRuntime` 里按真实链接断言
 * （见那里的 `env` 检查）。
 */
const REQUIRED_EXECUTABLES = [
	'usr/bin/node',
	'usr/bin/bun',
	'usr/bin/adb',
	'usr/bin/vision',
	'usr/bin/screen',
	'usr/bin/linux-run',
	'usr/bin/ccusage',
	// 备份导出用：保留 pg_dump/psql（来自 postgresql 包），只删「起 postgres 服务端」的路径。
	'usr/bin/pg_dump',
	'usr/bin/psql',
]

/** 必须存在、但不需要可执行位的运行时文件（搜索/Bun/宿主都是共享库，由受管进程 System.load）。 */
const REQUIRED_RUNTIME_FILES = [
	'usr/lib/libmeilisearch.so',
	'usr/lib/libbun.so',
	'usr/lib/libbunhost.so',
	// :db 的 bundle、wasm/data 资源与构建期种子。缺一个首启就起不来，构建阶段直接失败。
	'db/pglite-server.js',
	'db/pglite.wasm',
	'db/pglite.data',
	'db/initdb.wasm',
	'db/seed.zip',
]

/** usr/bin/bun 现在是 launcher；Termux 的 88.8 MB bun 没被替换掉时用体积兜住。 */
const BUN_LAUNCHER_MAX_BYTES = 2 * 1024 * 1024

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46])

/**
 * 不进包的目录（相对 prefix 根）。
 *
 * include 是 C 头文件（设备上没有编译原生代码的场景，daemon 构建也禁止 native addon），
 * lib/cmake、lib/pkgconfig、lib 下的 *.a/*.h 同理；
 * man/info 只有 man/info 命令会读，产品不带这两个命令；doc 是各包的文档与
 * copyright 链接，许可证正文统一由 termux-licenses 提供在 usr/share/LICENSES。
 * 上一版产物也没有这些目录（差 27MB 资产、约 35MB APK），这里显式写清楚，避免
 * 又被当成"漏了文件"。
 */
const SKIPPED_PREFIX_DIRS = [
	'include/',
	'share/doc/',
	'share/man/',
	'share/info/',
	'share/aclocal/',
	// 构建期用的开发文件：cmake 配置、pkg-config 描述，运行时都不读。
	'lib/cmake/',
	'lib/pkgconfig/',
	// 设备上没有 man 命令。这些 .gz 还会被 AGP 的资源合并解压并去掉扩展名，
	// 与按源树生成的 manifest 对不上，导致安装器读不到文件（44613 实测）。
	'lib/node_modules/npm/man/',
	// cairo/fontconfig 只有 libcairo 自己用：Pillow 的 _imagingft 走 freetype + raqm，
	// vision 不读系统字体（默认字体数据在 Pillow 包里）。X11 只给 cairo 用。
	'share/X11/',
	'share/fonts/',
	'etc/fonts/',
	'lib/cairo/',
	// git 只在手机上做客户端（clone/fetch/push），不需要服务端与遗留工具。
	'share/gitweb/',
	'share/perl5/',
]

/** lib/ 下只给编译用的文件（静态库、头文件）。 */
const SKIPPED_LIB_FILE_PATTERN = /\.(a|h)$/

/**
 * 只给编译用的目录（按模式匹配）。
 *
 * python 的 config-<ver>-<triple>/ 里是 python.o、libpython.a、Makefile 这类嵌入/编译期文件，
 * 设备上没有编译原生代码的场景（daemon 构建也禁止 native addon），进包只增体积；
 * 而且 python.o 是 ET_REL，patchelf 会直接报 wrong ELF type。
 */
const SKIPPED_PREFIX_PATTERNS = [
	// 第三方包的测试套件不是运行时依赖；其中 numpy 的 .pkl.gz 会被 AGP 解压并去掉 .gz 扩展名，
	// 与按源树生成的 manifest 对不上（44613 同类问题），APK 资产校验会直接失败。
	/^lib\/python[^/]*\/site-packages\/.+\/tests\//,
	// git 服务端与遗留工具（daemon/http-backend/http-push/imap 等）：手机不做 git server，
	// clone/fetch/push 依赖的 git-remote-http 保留。
	/^bin\/(scalar|git-shell|git-cvsserver)$/,
	/^libexec\/git-core\/(git-daemon|git-http-backend|git-imap-send|git-http-push|git-http-fetch|git-cvsserver|git-p4|git-archimport|git-cvsimport|git-instaweb)$/,
	// AVIF/AV1 编解码链：vision 只用 PNG/JPEG，Pillow 的 AvifImagePlugin 对缺失 _avif
	// 有 ImportError 兜底，这些库只被 libavif 与对应命令行工具引用。
	/^lib\/lib(avif|aom|SvtAv1Enc|dav1d|rav1e)\.so/,
	/^bin\/(avifdec|avifenc|avifgainmaputil|SvtAv1EncApp|dav1d)$/,
	/^lib\/python[^/]*\/site-packages\/PIL\/_avif.*\.so$/,
	// cairo/fontconfig/X11：_imaging 的 NEEDED 只要 freetype/raqm/harfbuzz/glib 与 libxcb，
	// 不需要 cairo/fontconfig；libxcb.so 本体保留，只删扩展库。
	/^lib\/lib(cairo|fontconfig|X11|Xext|Xrender|pixman)[.-]/,
	/^lib\/libxcb-/,
	/^lib\/libharfbuzz-cairo\.so$/,
]

function fail(message) {
	throw new RuntimeBuildError(message)
}

function log(message) {
	console.log(`[android-runtime] ${message}`)
}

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

const DEB_FILE_PATTERN = /^(.+?)_(.+?)_(aarch64|all)\.deb$/

/** 按 lock 里的规范化文件名解析包信息；版本段的下划线还原成 epoch 冒号。 */
export function parseDebFileName(file) {
	const match = DEB_FILE_PATTERN.exec(file)
	if (!match) return null
	return { package: match[1], version: match[2].replace(/_/g, ':'), arch: match[3] }
}

/**
 * bootstrap 官方 ZIP 的文件名：按 Termux 官方 release tag 派生。
 *
 * 云盘 bootstrap/ 是全体分支共用的一份，文件名必须带版本号：固定名会被别的分支的升级覆盖，
 * 其他分支（含主干）的锁当场校验失败。
 */
export function bootstrapFileName(version) {
	return `bootstrap-aarch64-${version}.zip`
}

/**
 * 进 APK 的 zst 文件名：官方版本 + 内容 sha 前 12 位。
 *
 * 同一官方版本重打包时内容会变（例如补回空目录），文件名跟着内容变；
 * 不在版本号后面叠我们自己的 repack 序号，避免把内部打包次数伪装成 Termux 版本。
 */
export function bootstrapZstdFileName(version, zstdSha256) {
	return `bootstrap-aarch64-${version}-${zstdSha256.slice(0, 12)}.zip.zst`
}

/**
 * 锁里的 bootstrap 文件名和版本不一致时返回问题描述。
 *
 * 只在使用资产之前校验（构建、夜间检查），不放在 readLock 里：升级 bootstrap 时锁必然经过
 * 「version 已是新版、file 还是上一版」的中间态，pack-bootstrap.mjs 要靠那时读到的锁来算并回填文件名。
 */
export function bootstrapFileNameProblem(lock) {
	const file = bootstrapFileName(lock.termuxBootstrap.version)
	if (lock.termuxBootstrap.file !== file) {
		return `packages.lock.json 的 termuxBootstrap.file 应为 ${file}（文件名按 Termux 官方 release tag 派生；用 pack-bootstrap.mjs 生成）`
	}
	if (!lock.termuxBootstrap.zstdSha256) return 'packages.lock.json 的 termuxBootstrap 缺少 zstdSha256'
	const zstdFile = bootstrapZstdFileName(lock.termuxBootstrap.version, lock.termuxBootstrap.zstdSha256)
	if (lock.termuxBootstrap.zstdFile !== zstdFile) {
		return `packages.lock.json 的 termuxBootstrap.zstdFile 应为 ${zstdFile}（文件名带 zst 内容 sha 前 12 位：云盘 bootstrap/ 全体分支共用，同一官方版本重打包靠内容区分）`
	}
	return null
}

export function readLock(repoRoot = REPO_ROOT) {
	const path = join(repoRoot, 'deploy/android-runtime/packages.lock.json')
	const lock = JSON.parse(readFileSync(path, 'utf8'))
	if (lock.schemaVersion !== 1) fail(`packages.lock.json schemaVersion 不支持：${lock.schemaVersion}`)
	for (const key of ['termux', 'pi', 'meilisearch', 'vision', 'sysroot', 'termuxBootstrap', 'ccusage', 'tzdata']) {
		if (!lock[key]) fail(`packages.lock.json 缺少 ${key} 段`)
	}
	return lock
}

/**
 * 按 lock 校验本地资产目录。所有问题一次列全，避免"改一个再跑一次"。
 * 返回解包/拷贝要用的绝对路径。
 */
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
	if (buffer.readUInt32LE(info.localOffset) !== 0x04034b50) fail('bootstrap zip 本地头损坏：' + name)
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
	if ((bashMode & 0o100) === 0) fail('bootstrap zip 里 bin/bash 没有可执行位（mode ' + bashMode.toString(8) + '）')
	// 解包时按这份清单设可执行位：bootstra 里 apt methods、gawk 插件等大量文件不在 bin/ 下，
	// 只按目录猜会把它们设成 0600，apt 拉 https 时直接 Permission denied。
	const executables = [...entries.entries()]
		.filter(([name, mode]) => !name.endsWith('/') && (mode & 0o111) !== 0)
		.map(([name]) => name)
		.sort()
	return { entries: entries.size, executables }
}

export function verifyAssets({ assetsDir, lock }) {
	const bootstrapNameProblem = bootstrapFileNameProblem(lock)
	if (bootstrapNameProblem) fail(bootstrapNameProblem)

	const problems = []
	const debs = []
	for (const entry of lock.termux.packages) {
		const path = join(assetsDir, 'debs', entry.file)
		if (!existsSync(path)) {
			problems.push(`缺少 deb：debs/${entry.file}（${entry.package} ${entry.version}）`)
			continue
		}
		const size = statSync(path).size
		if (size !== entry.size) {
			problems.push(`deb 大小不符：debs/${entry.file} 期望 ${entry.size} 实际 ${size}`)
			continue
		}
		const digest = sha256File(path)
		if (digest !== entry.sha256) {
			problems.push(`deb sha256 不符：debs/${entry.file} 期望 ${entry.sha256} 实际 ${digest}`)
			continue
		}
		debs.push({ ...entry, path })
	}

	const piPath = join(assetsDir, 'pi', lock.pi.file)
	if (!existsSync(piPath)) {
		problems.push(`缺少 Pi 归档：pi/${lock.pi.file}`)
	} else {
		const size = statSync(piPath).size
		if (size !== lock.pi.size) problems.push(`Pi 归档大小不符：期望 ${lock.pi.size} 实际 ${size}`)
		else if (sha256File(piPath) !== lock.pi.sha256) problems.push(`Pi 归档 sha256 不符：pi/${lock.pi.file}`)
	}

	// tzdata：Android 没有 IANA zoneinfo，ccusage 解析 --timezone 需要它。
	const tzdataPath = join(assetsDir, 'tzdata', lock.tzdata.file)
	if (!existsSync(tzdataPath)) {
		problems.push(`缺少 tzdata 包：tzdata/${lock.tzdata.file}`)
	} else {
		const size = statSync(tzdataPath).size
		if (size !== lock.tzdata.size) problems.push(`tzdata 包大小不符：期望 ${lock.tzdata.size} 实际 ${size}`)
		else if (sha256File(tzdataPath) !== lock.tzdata.sha256) problems.push(`tzdata 包 sha256 不符：tzdata/${lock.tzdata.file}`)
	}

	// ccusage 同时是桌面安装版本和手机内置版本的唯一来源：锁里的版本必须跟安装目录一致。
	const ccusagePath = join(assetsDir, 'ccusage', lock.ccusage.file)
	if (!existsSync(ccusagePath)) {
		problems.push(`缺少 ccusage 归档：ccusage/${lock.ccusage.file}`)
	} else {
		const size = statSync(ccusagePath).size
		if (size !== lock.ccusage.size) problems.push(`ccusage 归档大小不符：期望 ${lock.ccusage.size} 实际 ${size}`)
		else if (sha256File(ccusagePath) !== lock.ccusage.sha256) problems.push(`ccusage 归档 sha256 不符：ccusage/${lock.ccusage.file}`)
	}
	const catalogCcusageVersion = ENGINE_INSTALL_CATALOG.ccusage?.version?.default
	if (catalogCcusageVersion !== lock.ccusage.version) {
		problems.push(
			`ccusage 版本与安装目录不一致：lock ${lock.ccusage.version}，catalog ${catalogCcusageVersion}`,
		)
	}

	const meiliDir = join(assetsDir, 'meilisearch', lock.meilisearch.version)
	const meiliArtifact = join(meiliDir, lock.meilisearch.artifact)
	if (!existsSync(meiliArtifact)) {
		problems.push(`缺少 Meilisearch 产物：meilisearch/${lock.meilisearch.version}/${lock.meilisearch.artifact}`)
	} else {
		const size = statSync(meiliArtifact).size
		if (size !== lock.meilisearch.size) problems.push(`Meilisearch 大小不符：期望 ${lock.meilisearch.size} 实际 ${size}`)
		else if (sha256File(meiliArtifact) !== lock.meilisearch.sha256) problems.push('Meilisearch sha256 不符：meilisearch/' + lock.meilisearch.version + '/' + lock.meilisearch.artifact)
	}
	// libbun 三件（libbun.so.zst / bun / libbunhost.so）按 buildId + MANIFEST.json 校验：
	// 同一版本目录下会有多次构建，靠 buildId 区分，缺件或 sha 不符直接失败。
	const libbunDir = join(assetsDir, 'libbun', lock.libbun.version, lock.libbun.buildId)
	const libbunManifestPath = join(libbunDir, 'MANIFEST.json')
	if (!existsSync(libbunManifestPath)) {
		problems.push(`缺少 libbun 清单：libbun/${lock.libbun.version}/${lock.libbun.buildId}/MANIFEST.json`)
	} else {
		for (const artifact of lock.libbun.artifacts) {
			const path = join(libbunDir, artifact.file)
			if (!existsSync(path)) {
				problems.push(`缺少 libbun 产物：libbun/${lock.libbun.version}/${lock.libbun.buildId}/${artifact.file}`)
				continue
			}
			const size = statSync(path).size
			if (size !== artifact.size) {
				problems.push(`libbun ${artifact.file} 大小不符：期望 ${artifact.size} 实际 ${size}`)
			} else if (sha256File(path) !== artifact.sha256) {
				problems.push(`libbun ${artifact.file} sha256 不符`)
			}
		}
	}
	if (!existsSync(join(meiliDir, 'build-info.json'))) {
		problems.push(`缺少 meilisearch/${lock.meilisearch.version}/build-info.json（install.mjs 需要它）`)
	}

	const visionModels = []
	for (const entry of lock.vision.models) {
		const path = join(assetsDir, 'vision', entry.file)
		if (!existsSync(path)) {
			problems.push(`缺少 vision 模型：vision/${entry.file}`)
			continue
		}
		const size = statSync(path).size
		if (size !== entry.size) {
			problems.push(`vision 模型大小不符：vision/${entry.file} 期望 ${entry.size} 实际 ${size}`)
			continue
		}
		const digest = sha256File(path)
		if (digest !== entry.sha256) {
			problems.push(`vision 模型 sha256 不符：vision/${entry.file} 期望 ${entry.sha256} 实际 ${digest}`)
			continue
		}
		visionModels.push({ ...entry, path })
	}

	const sysrootDebs = []
	for (const entry of lock.sysroot.packages) {
		const path = join(assetsDir, 'sysroot', entry.file)
		if (!existsSync(path)) {
			problems.push(`缺少 sysroot deb：sysroot/${entry.file}（${entry.package} ${entry.version}）`)
			continue
		}
		const size = statSync(path).size
		if (size !== entry.size) {
			problems.push(`sysroot deb 大小不符：sysroot/${entry.file} 期望 ${entry.size} 实际 ${size}`)
			continue
		}
		const digest = sha256File(path)
		if (digest !== entry.sha256) {
			problems.push(`sysroot deb sha256 不符：sysroot/${entry.file} 期望 ${entry.sha256} 实际 ${digest}`)
			continue
		}
		sysrootDebs.push({ ...entry, path })
	}

	const bootstrapPath = join(assetsDir, 'bootstrap', lock.termuxBootstrap.file)
	let bootstrapExecutables = []
	let bootstrapCheckList = []
	if (!existsSync(bootstrapPath)) {
		problems.push('缺少 Termux bootstrap：bootstrap/' + lock.termuxBootstrap.file)
	} else {
		const size = statSync(bootstrapPath).size
		if (size !== lock.termuxBootstrap.size) {
			problems.push('bootstrap 大小不符：期望 ' + lock.termuxBootstrap.size + ' 实际 ' + size)
		} else if (sha256File(bootstrapPath) !== lock.termuxBootstrap.sha256) {
			problems.push('bootstrap sha256 不符：bootstrap/' + lock.termuxBootstrap.file)
		} else {
			const verified = verifyBootstrapZip({ path: bootstrapPath })
			bootstrapExecutables = verified.executables
			bootstrapCheckList = buildBootstrapCheckList(bootstrapPath)
			problems.push(...verifyBootstrapAlignment({ zipPath: bootstrapPath }))
		}
	}

	// 压缩产物进 APK；官方 ZIP 留作校验和清单来源，不作为安装资产。
	const zstdFile = lock.termuxBootstrap.zstdFile
	const bootstrapZstdPath = zstdFile ? join(assetsDir, 'bootstrap', zstdFile) : ''
	if (!zstdFile) {
		problems.push('packages.lock.json 的 termuxBootstrap 缺少 zstdFile')
	} else if (!existsSync(bootstrapZstdPath)) {
		problems.push('缺少 Termux bootstrap 压缩产物：bootstrap/' + zstdFile)
	} else {
		const size = statSync(bootstrapZstdPath).size
		if (size !== lock.termuxBootstrap.zstdSize) {
			problems.push('bootstrap 压缩产物大小不符：期望 ' + lock.termuxBootstrap.zstdSize + ' 实际 ' + size)
		} else if (sha256File(bootstrapZstdPath) !== lock.termuxBootstrap.zstdSha256) {
			problems.push('bootstrap 压缩产物 sha256 不符：bootstrap/' + zstdFile)
		}
	}

	if (problems.length > 0) {
		fail(
			[
				`本地资产目录不完整：${assetsDir}`,
				...problems.map((p) => `  - ${p}`),
				'',
				`准备方式见 deploy/android-runtime/README.md；同步本机缓存：`,
				`  cloud139 sync cloud:${REMOTE_ASSETS_DIR} "${assetsDir}" -r`,
				`  （sha256 不符时先删掉对应文件再同步；sync 只按修改时间与大小判断）`,
			].join('\n'),
		)
	}
	return {
		debs,
		piPath,
		ccusagePath,
		tzdataPath,
		meiliArtifact,
		libbunDir,
		visionModels,
		sysrootDebs,
		bootstrapPath,
		bootstrapExecutables,
		bootstrapCheckList,
		bootstrapZstdPath,
	}
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { stdio: 'inherit', ...options })
	if (result.error) throw result.error
	if (result.status !== 0) fail(`命令失败（${result.status}）：${command} ${args.join(' ')}`)
}

function runCapture(command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: 'utf8', ...options })
	if (result.error) throw result.error
	if (result.status !== 0) {
		fail(`命令失败（${result.status}）：${command} ${args.join(' ')}\n${result.stderr || result.stdout}`)
	}
	return result.stdout
}

/**
 * 包名 ≠ 命令名的补链。
 *
 * netcat-openbsd 只提供 usr/bin/netcat-openbsd，没有 nc：不补链的话 `nc` 会按 PATH
 * 落到 /system/bin/nc（toybox），我们打包的这份永远调不到。这里在解包后的 prefix 里
 * 补符号链接，manifest 会按符号链接生成 LINK 行，安装器照常重建。
 */
function ensureCompatLinks(prefixRoot) {
	// prefixRoot 本身就是 …/files/usr，只拼 bin/。
	const targets = [['bin/nc', 'netcat-openbsd']]
	for (const [linkPath, target] of targets) {
		const link = join(prefixRoot, linkPath)
		if (existsSync(link)) continue
		// 声明式补链：目标不存在说明「以为要补的东西根本没进包」，静默跳过会把问题藏起来。
		if (!existsSync(join(prefixRoot, 'bin', target))) fail(`补链目标不存在：${target}`)
		symlinkSync(target, link)
		log(`补符号链接：${linkPath} -> ${target}`)
	}
}

/**
 * 同一键可由多个任务解包，各自在临时目录准备，原子改名发布完整目录。
 * 正式目录只读；并发输家只清自己的临时目录，不碰赢家的目录。
 */
export function materializeCache({ cacheRoot, kind, key, populate }) {
	const parent = join(cacheRoot, kind)
	const root = join(parent, key)
	const complete = join(root, '.complete')
	if (existsSync(complete)) {
		log(`复用 ${kind} 缓存：${root}`)
		return root
	}
	mkdirSync(parent, { recursive: true })
	const staging = mkdtempSync(join(parent, `.tmp-${key}-`))
	try {
		populate(staging)
		mkdirSync(join(staging, '.complete'))
		try {
			renameSync(staging, root)
		} catch (error) {
			if (!['ENOTEMPTY', 'EEXIST'].includes(error.code) || !existsSync(complete)) throw error
		}
		return root
	} finally {
		rmSync(staging, { recursive: true, force: true })
	}
}

/** 解包全部 deb 到 prefix 树，结果按 lock 内容做缓存（同一份包集合只解一次）。 */
export function extractPrefix({ debs, lock, cacheRoot }) {
	const key = createHash('sha256')
		.update(`prefix-${CACHE_LAYOUT_VERSION}\n`)
		.update(debs.map((d) => d.sha256).join('\n'))
		.digest('hex')
		.slice(0, 16)
	const root = materializeCache({
		cacheRoot,
		kind: 'prefix',
		key,
		populate: (staging) => {
			// Termux deb 内部是绝对路径 /data/data/com.termux/files/usr/…，解包后从 files/usr 取 prefix。
			for (const entry of debs) {
				runCapture('dpkg-deb', ['-x', entry.path, staging])
			}
			// 补链也在发布前做完：发布后的缓存不允许再被任何构建修改
			// （两个构建同时补链时，后到的那个会因 EEXIST 直接退出）。
			ensureCompatLinks(join(staging, 'data/data/com.termux/files/usr'))
		},
	})
	const prefixRoot = join(root, 'data/data/com.termux/files/usr')
	if (!existsSync(prefixRoot)) fail(`deb 解包后没有 prefix：${prefixRoot}`)
	log(`prefix 就绪（${debs.length} 个 deb）：${prefixRoot}`)
	return prefixRoot
}

/**
 * 解包 Debian sysroot（glibc 运行库）：只保留运行期需要的 .so 与 nsswitch/hosts/passwd/group。
 *
 * Debian 13 合并了 /usr：deb 里没有 lib/，loader 在 usr/lib/ld-linux-aarch64.so.1。
 * 兼容层把 tree/usr 绑到 /usr、tree/usr/lib 绑到 /lib，所以这里只落一份真实文件（不建符号链接：
 * APK assets 不保存链接，manifest 也不会重建 runtime 树里的链接）。
 */
export function extractSysroot({ debs, cacheRoot, caCert }) {
	const key = sysrootCacheKey(debs, undefined, caCert)
	const root = materializeCache({
		cacheRoot,
		kind: 'sysroot',
		key,
		populate: (staging) => populateSysroot(staging, debs, caCert),
	})
	return join(root, 'tree')
}

/**
 * sysroot 缓存键：deb 集合 + 仓库内的四个 /etc 模板内容。
 * 只改模板、不改 deb 时也必须换键，否则会复用带旧模板的缓存（模板文件名不变，仅靠 mtime 判断不出内容变化）。
 */
export function sysrootCacheKey(debs, templatesDir = join(NATIVE_SOURCE_DIR, 'sysroot-etc'), caCert = null) {
	return createHash('sha256')
		.update(`sysroot-${CACHE_LAYOUT_VERSION}\n`)
		.update(debs.map((entry) => entry.sha256).join('\n'))
		.update('\n')
		.update(caCert?.sha256 ?? 'no-ca')
		.update('\n')
		.update(sysrootTemplatesFingerprint(templatesDir))
		.digest('hex')
		.slice(0, 16)
}

function sysrootTemplatesFingerprint(templatesDir) {
	return SYSROOT_TEMPLATES.map((name) => {
		const path = join(templatesDir, name)
		if (!existsSync(path)) fail('缺少 sysroot 模板：' + path)
		return name + '\0' + readFileSync(path, 'utf8')
	}).join('\n')
}

function populateSysroot(root, debs, caCert) {
	const extracted = join(root, 'raw')
	mkdirSync(extracted, { recursive: true })
	for (const entry of debs) runCapture('dpkg-deb', ['-x', entry.path, extracted])
	const tree = join(root, 'tree')

	const libDir = join(extracted, 'usr/lib/aarch64-linux-gnu')
	if (!existsSync(libDir)) fail('sysroot 解包后没有 usr/lib/aarch64-linux-gnu：' + extracted)
	mkdirSync(join(tree, 'usr/lib/aarch64-linux-gnu'), { recursive: true })
	mkdirSync(join(tree, 'etc'), { recursive: true })
	let libraries = 0
	for (const name of readdirSync(libDir)) {
		if (!name.includes('.so')) continue
		// copyFileSync 跟随符号链接落成真实文件；cpSync(dereference) 对链接源会报 ERR_FS_EISDIR。
		copyFileSync(join(libDir, name), join(tree, 'usr/lib/aarch64-linux-gnu', name))
		libraries++
	}
	const loader = [join(extracted, 'usr/lib/ld-linux-aarch64.so.1'), join(libDir, 'ld-linux-aarch64.so.1')].find(
		(candidate) => existsSync(candidate),
	)
	if (!loader) fail('sysroot 里没有 ld-linux-aarch64.so.1：' + extracted)
	copyFileSync(loader, join(tree, 'usr/lib/ld-linux-aarch64.so.1'))
	/*
	 * musl 的 loader 在 deb 里是软链（usr/lib/ld-musl-aarch64.so.1 → aarch64-linux-musl/libc.so），
	 * 而 APK assets 不保存链接，所以直接落真实文件；musl loader 自己消化 libc 的 DT_NEEDED。
	 * musl 程序只认 /lib/ld-musl-aarch64.so.1，兼容层把 tree/lib 绑到 /lib 与 /usr/lib。
	 */
	const muslLoader = [
		join(extracted, 'usr/lib/aarch64-linux-musl/libc.so'),
		join(extracted, 'usr/lib/ld-musl-aarch64.so.1'),
	].find((candidate) => existsSync(candidate))
	if (!muslLoader) fail('sysroot 里没有 musl libc（musl 包缺失）：' + extracted)
	copyFileSync(muslLoader, join(tree, 'usr/lib/ld-musl-aarch64.so.1'))
	// 自检程序：用 libc-bin 的 getent（glibc 动态 + 离线读 sysroot 的 passwd），
	// 让 App 自检真正经过兼容层（proot + loader + sysroot + 状态 socket），而不是跑系统命令。
	const getent = join(extracted, 'usr/bin/getent')
	if (!existsSync(getent)) fail('sysroot 里没有 usr/bin/getent：' + extracted)
	mkdirSync(join(tree, 'usr/bin'), { recursive: true })
	copyFileSync(getent, join(tree, 'usr/bin/bee-selfcheck'))
	chmodSync(join(tree, 'usr/bin/bee-selfcheck'), 0o755)
	// Debian 的 /etc/nsswitch.conf、/etc/hosts 来自 base-files/base-passwd，不在这几个运行库包里；
	// 兼容层用仓库内的最小模板，避免为了四个小文件再引入一个包（也用确定内容代替发行版默认值）。
	for (const name of SYSROOT_TEMPLATES) {
		copyFileSync(join(NATIVE_SOURCE_DIR, 'sysroot-etc', name), join(tree, 'etc', name))
	}
	/*
	 * CA：glibc 程序零配置要用两处默认路径——curl 等读 /etc/ssl/certs/ca-certificates.crt，
	 * Debian OpenSSL 的 OPENSSLDIR=/usr/lib/ssl 读 /usr/lib/ssl/cert.pem。
	 * 复用运行时已有的 Termux ca-certificates（同一份 Mozilla 根证书），不额外引入 Debian 包。
	 */
	if (!caCert) fail('缺少 ca-certificates deb，无法给 sysroot 放 CA')
	const caExtracted = join(root, 'ca')
	mkdirSync(caExtracted, { recursive: true })
	runCapture('dpkg-deb', ['-x', caCert.path, caExtracted])
	const caBundle = join(caExtracted, 'data/data/com.termux/files/usr/etc/tls/cert.pem')
	if (!existsSync(caBundle)) fail('ca-certificates 里没有 etc/tls/cert.pem：' + caBundle)
	mkdirSync(join(tree, 'etc/ssl/certs'), { recursive: true })
	mkdirSync(join(tree, 'usr/lib/ssl'), { recursive: true })
	copyFileSync(caBundle, join(tree, 'etc/ssl/certs/ca-certificates.crt'))
	copyFileSync(caBundle, join(tree, 'usr/lib/ssl/cert.pem'))
	log('解包 ' + debs.length + ' 个 sysroot deb → ' + libraries + ' 个库 + loader')
	return tree
}

/** 把 sysroot 树放进运行时 assets（usr/lib/bee-sysroot），供兼容层 proot -b 使用。 */
function installSysroot({ runtimeRoot, debs, cacheRoot, caCert }) {
	const tree = extractSysroot({ debs, cacheRoot, caCert })
	const target = join(runtimeRoot, 'usr/lib/bee-sysroot')
	rmSync(target, { recursive: true, force: true })
	mkdirSync(target, { recursive: true })
	cpSync(join(tree, 'usr'), join(target, 'usr'), { recursive: true })
	cpSync(join(tree, 'etc'), join(target, 'etc'), { recursive: true })
	log('安装 sysroot → ' + target)
}

/**
 * 覆盖运行时里的 termux-exec shim，并放入 linux-run（两者都由 native/build-termux-exec.mjs 产出）。
 *
 * proot 需要 Termux 的 libandroid-shmem（用到 libandroid_shmdt_fd 等新符号），而运行时里
 * usr/lib/libandroid-shmem.so 稍后会被 install-runtime-shim 换成给 PostgreSQL 用的 memfd 版，
 * 那个版本没有这些符号。这里把 Termux 版另存为 libbee-android-shmem.so，并把 proot 的
 * DT_NEEDED 改过去，两个消费者互不影响。
 */
/**
 * 校验随仓库提交的预编译产物：文件名、大小、sha256 都必须与 lock 一致。
 *
 * 这两个文件会拦截所有 exec（shim）或直接决定外部程序怎么跑（linux-run），
 * 二进制和补丁源码一旦漂移就必须在构建时失败，不能带着不一致的产物发版。
 */
export function verifyPrebuilt({ lock, dir = join(NATIVE_SOURCE_DIR, 'prebuilt') }) {
	const problems = []
	const entries = lock.prebuilt?.files ?? []
	if (entries.length === 0) problems.push('packages.lock.json 的 prebuilt 段为空')
	for (const entry of entries) {
		const path = join(dir, entry.file)
		if (!existsSync(path)) {
			problems.push('缺少预编译产物：' + entry.file)
			continue
		}
		const size = statSync(path).size
		if (size !== entry.size) {
			problems.push('预编译产物大小不符：' + entry.file + '（期望 ' + entry.size + '，实际 ' + size + '）')
			continue
		}
		const digest = sha256File(path)
		if (digest !== entry.sha256) {
			problems.push(
				'预编译产物 sha256 不符：' + entry.file + '（期望 ' + entry.sha256 + '，实际 ' + digest +
					'）；确认改动后运行 native/build-termux-exec.mjs 重建并更新 lock',
			)
		}
	}
	if (problems.length > 0) fail(['预编译产物校验失败：' + dir, ...problems.map((p) => '  - ' + p)].join('\n'))
	return entries
}

function installNativePrebuilt({ runtimeRoot, prefixRoot, lock }) {
	verifyPrebuilt({ lock })
	const termuxShmem = join(prefixRoot, 'lib/libandroid-shmem.so')
	if (!existsSync(termuxShmem)) fail('prefix 里缺少 libandroid-shmem.so：' + termuxShmem)
	const shmemTarget = join(runtimeRoot, 'usr/lib/libbee-android-shmem.so')
	mkdirSync(dirname(shmemTarget), { recursive: true })
	copyFileSync(termuxShmem, shmemTarget)
	chmodSync(shmemTarget, 0o755)
	run('patchelf', ['--set-soname', 'libbee-android-shmem.so', shmemTarget])
	run('patchelf', ['--replace-needed', 'libandroid-shmem.so', 'libbee-android-shmem.so', join(runtimeRoot, 'usr/bin/proot')])
	const pairs = [
		['libtermux-exec-direct-ld-preload.so', 'usr/lib/libtermux-exec-direct-ld-preload.so', 0o755],
		['linux-run', 'usr/bin/linux-run', 0o755],
	]
	for (const [name, relative, mode] of pairs) {
		const source = join(NATIVE_SOURCE_DIR, 'prebuilt', name)
		if (!existsSync(source)) fail('缺少预编译产物：' + source + '（运行 native/build-termux-exec.mjs 重新生成）')
		// 这两个二进制会拦截所有 exec，必须能追到源码：lock 里登记了它们的 sha256，
		// 二进制和补丁源码一旦漂移就在这里失败，而不是带着不一致的产物发版。
		const expected = (lock.prebuilt?.files ?? []).find((entry) => entry.file === name)
		if (!expected) fail('packages.lock.json 的 prebuilt 缺少登记：' + name)
		const target = join(runtimeRoot, relative)
		mkdirSync(dirname(target), { recursive: true })
		cpSync(source, target)
		chmodSync(target, mode)
	}
	// 安装期 Node 平台伪装：daemon 用 NODE_OPTIONS 注入，只作用于安装子进程，运行期不加载。
	const nodeShim = join(NATIVE_SOURCE_DIR, 'bee-node-linux-shim.cjs')
	if (!existsSync(nodeShim)) fail('缺少 Node 平台 shim：' + nodeShim)
	const nodeShimTarget = join(runtimeRoot, 'usr/lib/bee-node-linux-shim.cjs')
	mkdirSync(dirname(nodeShimTarget), { recursive: true })
	copyFileSync(nodeShim, nodeShimTarget)
	chmodSync(nodeShimTarget, 0o644)
	log('安装兼容层：patched termux-exec + linux-run + Node 平台 shim')
}
/**
 * 解析 deb 的文件列表，返回 prefix 相对路径集合（如 bin/fastboot）。
 *
 * android-tools 整包有 12 个二进制（fastboot / lpmake / avbtool …），手机端只用 adb。
 * THIRD-PARTY-NOTICES 登记的也是"仅 bin/adb"，所以按包内清单精确取，而不是靠文件名硬编码。
 */
export function parseDebFileList(output) {
	const paths = new Set()
	for (const line of output.split('\n')) {
		// dpkg-deb -c 行首是权限位：d=目录、l=符号链接、-=普通文件。
		if (!/^[-l]/.test(line)) continue
		const match = /\s\.\/(.+?)(?:\s+->\s+.*)?$/.exec(line)
		if (!match) continue
		const absolute = match[1]
		const marker = '/usr/'
		const index = absolute.indexOf(marker)
		if (index < 0) continue
		paths.add(absolute.slice(index + marker.length))
	}
	return paths
}

/** 从 android-tools 包里挑出除 bin/adb 之外的文件，构建时跳过。 */
export function androidToolsSkipList({ debPath }) {
	const result = spawnSync('dpkg-deb', ['-c', debPath], { encoding: 'utf8' })
	if (result.error) throw result.error
	if (result.status !== 0) fail(`读取 android-tools 包列表失败：${debPath}\n${result.stderr}`)
	const skip = new Set()
	for (const path of parseDebFileList(result.stdout)) {
		if (path === 'bin/adb') continue
		skip.add(path)
	}
	return skip
}

/**
 * Pi 归档里只给开发/调试用的文件不进包：source map、类型声明、docs 下的截图、CHANGELOG。
 *
 * docs/*.md 必须保留：Pi 的系统提示词直接引用 docs/extensions.md、docs/models.md 等，
 * Agent 会按路径去读。LICENSE 等许可证文件也保留。
 */
const PI_SKIPPED_FILE_PATTERNS = [/\.map$/, /\.d\.(ts|mts|cts)$/]

/** 删除 Pi 归档中的调试/文档文件，返回删除数量（0 表示归档里本来就没有）。 */
export function prunePiRuntime({ runtimeRoot }) {
	const piRoot = join(runtimeRoot, 'pi')
	if (!existsSync(piRoot)) return 0
	let removed = 0
	const walk = (dir, rel) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const absolute = join(dir, entry.name)
			const relativePath = rel ? `${rel}/${entry.name}` : entry.name
			if (entry.isDirectory()) {
				walk(absolute, relativePath)
				continue
			}
			if (!entry.isFile()) continue
			const inDocs = relativePath.includes('/docs/')
			const pruned =
				PI_SKIPPED_FILE_PATTERNS.some((pattern) => pattern.test(relativePath)) ||
				relativePath.endsWith('/CHANGELOG.md') ||
				(inDocs && relativePath.endsWith('.png'))
			if (!pruned) continue
			rmSync(absolute)
			removed += 1
		}
	}
	walk(piRoot, '')
	if (removed > 0) log(`pi: 跳过 ${removed} 个调试/文档文件`)
	return removed
}

/** 安装 browser 命令：Node 脚本放 usr/lib/browser，入口脚本放 usr/bin（和 vision 同一套）。 */
function installBrowser({ runtimeRoot }) {
	const libDir = join(runtimeRoot, 'usr/lib/browser')
	mkdirSync(libDir, { recursive: true })
	for (const entry of readdirSync(BROWSER_SOURCE_DIR)) {
		if (!entry.endsWith('.mjs')) continue
		cpSync(join(BROWSER_SOURCE_DIR, entry), join(libDir, entry))
	}
	const binDir = join(runtimeRoot, 'usr/bin')
	mkdirSync(binDir, { recursive: true })
	const launcher = join(binDir, 'browser')
	cpSync(join(BROWSER_SOURCE_DIR, 'browser'), launcher)
	chmodSync(launcher, 0o755)
	log('browser: 安装管理命令')
}

/**
 * 安装 screen 命令：Node 脚本放 usr/lib/screen，入口脚本放 usr/bin（和 browser/vision 同一套）。
 * `sourceDir` 只给测试传临时目录；正式构建读仓库里的 deploy/android-runtime/screen。
 */
export function installScreen({ runtimeRoot, sourceDir = SCREEN_SOURCE_DIR }) {
	if (!existsSync(sourceDir)) fail(`screen 命令源码目录不存在：${relative(REPO_ROOT, sourceDir)}`)
	const modules = readdirSync(sourceDir).filter((entry) => entry.endsWith('.mjs'))
	if (modules.length === 0) fail(`screen 命令没有 .mjs 模块：${sourceDir}`)
	const libDir = join(runtimeRoot, 'usr/lib/screen')
	mkdirSync(libDir, { recursive: true })
	for (const entry of modules) cpSync(join(sourceDir, entry), join(libDir, entry))
	const source = join(sourceDir, 'screen')
	if (!existsSync(source)) fail(`screen 命令缺少入口脚本：${relative(REPO_ROOT, source)}`)
	const binDir = join(runtimeRoot, 'usr/bin')
	mkdirSync(binDir, { recursive: true })
	const launcher = join(binDir, 'screen')
	cpSync(source, launcher)
	chmodSync(launcher, 0o755)
	log(`screen: 安装命令（${modules.length} 个模块）`)
}

/** 安装 vision：代码、入口脚本、模型与许可文本。放在生成清单之前，清单会自动收录。 */
function installVision({ runtimeRoot, visionModels }) {
	const libDir = join(runtimeRoot, 'usr/lib/vision')
	mkdirSync(libDir, { recursive: true })
	for (const entry of readdirSync(VISION_SOURCE_DIR)) {
		if (!entry.endsWith('.py')) continue
		cpSync(join(VISION_SOURCE_DIR, entry), join(libDir, entry))
	}
	const binDir = join(runtimeRoot, 'usr/bin')
	mkdirSync(binDir, { recursive: true })
	const launcher = join(binDir, 'vision')
	cpSync(join(VISION_SOURCE_DIR, 'vision'), launcher)
	chmodSync(launcher, 0o755)
	const modelsDir = join(runtimeRoot, 'usr/share/vision/models')
	mkdirSync(modelsDir, { recursive: true })
	for (const model of visionModels) {
		cpSync(model.path, join(modelsDir, model.file))
	}
	const licenseDir = join(runtimeRoot, 'usr/share/licenses/ppocr')
	mkdirSync(licenseDir, { recursive: true })
	cpSync(join(VISION_SOURCE_DIR, 'LICENSE'), join(licenseDir, 'LICENSE'))
	log(`vision: 代码 ${readdirSync(libDir).length} 个文件，模型 ${visionModels.length} 个`)
}

/**
 * 找编译 jar 用的 Android SDK：android.jar（API 35）与 d8（build-tools 里版本最高的那份）。
 *
 * 依次看 $ANDROID_HOME、$ANDROID_SDK_ROOT，最后回落到这台机器的默认安装位置；每一处都要求
 * platform 与 build-tools 同时存在。缺哪个在错误信息里点名，不做降级、不猜替代品。
 */
export function resolveAndroidSdk({ env = process.env, fallback = '/home/ubuntu/opt/android-sdk' } = {}) {
	const roots = []
	for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
		const value = env[key]
		if (value) roots.push({ label: key, root: resolve(value) })
	}
	roots.push({ label: '默认路径', root: fallback })
	const problems = []
	for (const { label, root } of roots) {
		const androidJar = join(root, 'platforms/android-35/android.jar')
		const buildToolsRoot = join(root, 'build-tools')
		const d8 = existsSync(buildToolsRoot) ? pickD8(buildToolsRoot) : null
		const lambdaStubs = d8 ? join(buildToolsRoot, d8.name, 'core-lambda-stubs.jar') : null
		const missing = []
		if (!existsSync(androidJar)) missing.push('platforms/android-35/android.jar')
		if (!existsSync(buildToolsRoot)) missing.push('build-tools/')
		else if (!d8) missing.push('build-tools/*/d8')
		else if (!existsSync(lambdaStubs)) missing.push(`build-tools/${d8.name}/core-lambda-stubs.jar`)
		if (missing.length === 0) return { root, androidJar, d8, lambdaStubs }
		problems.push(`${label}（${root}）缺 ${missing.join('、')}`)
	}
	fail(
		`找不到 Android SDK 编译 jar：${problems.join('；')}。` +
			'装上 platforms;android-35 与 build-tools，或用 ANDROID_HOME / ANDROID_SDK_ROOT 指向 SDK 根目录。',
	)
}

/** build-tools 可能有多个版本（34/35/36 并存），取版本号最大的那份。 */
function pickD8(buildToolsRoot) {
	const candidates = []
	for (const name of readdirSync(buildToolsRoot)) {
		if (!/^\d+(\.\d+)*$/.test(name)) continue
		const path = join(buildToolsRoot, name, 'd8')
		if (existsSync(path)) candidates.push({ name, path })
	}
	if (candidates.length === 0) return null
	candidates.sort((left, right) => compareVersions(right.name, left.name))
	return candidates[0]
}

function compareVersions(left, right) {
	const a = left.split('.').map(Number)
	const b = right.split('.').map(Number)
	for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
		const x = a[index] ?? 0
		const y = b[index] ?? 0
		if (x !== y) return x - y
	}
	return 0
}

/**
 * 把一组 Java 源码编成「只含 classes.dex」的 jar：设备上 dalvikvm / uiautomator runtest 都按 dex 加载 jar。
 *
 * - javac 用 android.jar 当 bootclasspath：宿主 JDK 的 java.* 和 Android 的签名对不上，不能混用；
 * - d8 把 class 转 dex（--min-api 26），--classpath 让 d8 看到只参与编译、不进产物的类；
 * - 中间目录用 mktemp 建，结束删掉，仓库里只留最终 jar。
 */
function buildDexJar({ label, sources, androidJar, lambdaStubs, d8, destination, dexFilter = () => true }) {
	// 源码为空说明打包落点写错了；不产出空 jar 让问题留到设备上。
	if (sources.length === 0) fail(`${label}: 没有可编译的 Java 源码`)
	const temp = mkdtempSync(join(tmpdir(), `bee-${label.replace(/\.jar$/, '')}-`))
	try {
		const classesDir = join(temp, 'classes')
		const dexDir = join(temp, 'dex')
		mkdirSync(classesDir, { recursive: true })
		// android.jar 里没有 LambdaMetafactory：lambda 语法要靠 build-tools 的 core-lambda-stubs
		// 参与编译（d8 会把 invokedynamic 脱糖，设备上不需要这个 jar）。
		runCapture('javac', [
			'-source',
			'8',
			'-target',
			'8',
			'-encoding',
			'UTF-8',
			'-bootclasspath',
			androidJar,
			'-classpath',
			lambdaStubs,
			'-d',
			classesDir,
			...sources,
		])
		const classFiles = listFiles(classesDir)
			.filter((path) => path.endsWith('.class') && dexFilter(path))
			.map((path) => join(classesDir, path))
		if (classFiles.length === 0) fail(`${label}: javac 没有产出 class 文件`)
		mkdirSync(dexDir, { recursive: true })
		runCapture(d8.path, [
			'--lib',
			androidJar,
			'--classpath',
			classesDir,
			'--min-api',
			'26',
			'--output',
			dexDir,
			...classFiles,
		])
		if (!existsSync(join(dexDir, 'classes.dex'))) fail(`${label}: d8 没有产出 classes.dex`)
		mkdirSync(dirname(destination), { recursive: true })
		rmSync(destination, { force: true })
		runCapture('jar', ['--create', '--file', destination, '-C', dexDir, 'classes.dex'])
		const sizeKb = Math.round(statSync(destination).size / 1024)
		log(`${label}: ${sizeKb} KB（${classFiles.length} 个 class）`)
	} finally {
		rmSync(temp, { recursive: true, force: true })
	}
}

/**
 * 编 App 拉起虚拟屏幕服务、取元素树要用的两个 jar，放进 App 的 assets。
 *
 * - screen-service.jar：screen/src 下全部 Java（虚拟屏幕服务进程），给 App 从 assets 复制；
 * - vtree.jar：DisplayDump + uiautomator stub。stub 只参与编译，不进 dex——设备上由
 *   uiautomator 框架提供真实实现，把假类打进产物会遮蔽真类。
 *
 * assets/android/ 给 App 用（被 gitignore 忽略，每次构建重新生成）；vtree.jar 另外装进
 * runtime 的 usr/share/vision/——vision 命令在 runtime 里跑，按前缀路径取 jar 推到设备。
 * 缺 SDK / javac 直接失败，不降级。
 */
export function installAndroidJars({
	runtimeRoot,
	assetsDir = APP_ANDROID_ASSETS_DIR,
	screenSourceDir = SCREEN_SOURCE_DIR,
	vtreeSourceDir = VTREE_SOURCE_DIR,
} = {}) {
	if (!runtimeRoot) fail('installAndroidJars 需要 runtimeRoot：vtree.jar 要装进 usr/share/vision')
	const { root, androidJar, d8, lambdaStubs } = resolveAndroidSdk()
	log(`Android SDK: ${root}（build-tools ${d8.name}）`)
	const screenRoot = join(screenSourceDir, 'src')
	if (!existsSync(screenRoot)) fail(`虚拟屏幕服务源码目录不存在：${relative(REPO_ROOT, screenRoot)}`)
	const screenSources = listFiles(screenRoot)
		.filter((path) => path.endsWith('.java'))
		.map((path) => join(screenRoot, path))
	buildDexJar({
		label: 'screen-service.jar',
		sources: screenSources,
		androidJar,
		lambdaStubs,
		d8,
		destination: join(assetsDir, 'screen-service.jar'),
	})
	// vtree 的包名是 com.beecodeai.vision；stub 在 com.android.* / android.test.*，只编译不 dex。
	for (const dir of [join(vtreeSourceDir, 'com'), join(vtreeSourceDir, 'stub')]) {
		if (!existsSync(dir)) fail(`元素树源码目录不存在：${relative(REPO_ROOT, dir)}`)
	}
	const vtreeSources = listFiles(join(vtreeSourceDir, 'com'))
		.filter((path) => path.endsWith('.java'))
		.map((path) => join(vtreeSourceDir, 'com', path))
	const stubRoot = join(vtreeSourceDir, 'stub')
	const stubSources = listFiles(stubRoot)
		.filter((path) => path.endsWith('.java'))
		.map((path) => join(stubRoot, path))
	buildDexJar({
		label: 'vtree.jar',
		sources: [...vtreeSources, ...stubSources],
		androidJar,
		lambdaStubs,
		d8,
		destination: join(assetsDir, 'vtree.jar'),
		// uiautomator 的旧 test runner 在 Android 15 上会解析 android.test.RepetitiveTest；
		// 系统里已经删掉这个类，带上编译用的 stub 才能跑起来。
		dexFilter: (path) =>
			path.startsWith('com/beecodeai/vision/') || path === 'android/test/RepetitiveTest.class',
	})
	const visionJar = join(runtimeRoot, 'usr/share/vision/vtree.jar')
	mkdirSync(dirname(visionJar), { recursive: true })
	cpSync(join(assetsDir, 'vtree.jar'), visionJar)
	log('vtree.jar: 装进 usr/share/vision（vision 命令从这里推给设备）')
}

/** 把 prefix 里的普通文件按原 mode 复制进 assets 树；符号链接由 {@link materializePrefixLinks} 单独物化。 */
export function copyPrefixFiles({ prefixRoot, runtimeRoot, skipFiles = new Set() }) {
	let files = 0
	let links = 0
	let skipped = 0
	const walk = (dir, rel) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const absolute = join(dir, entry.name)
			const relativePath = rel ? `${rel}/${entry.name}` : entry.name
			if (entry.isSymbolicLink()) {
				links += 1
				continue
			}
			if (entry.isDirectory()) {
				walk(absolute, relativePath)
				continue
			}
			if (!entry.isFile()) continue
			const isDevLibFile = relativePath.startsWith('lib/') && SKIPPED_LIB_FILE_PATTERN.test(relativePath)
			if (
				SKIPPED_PREFIX_DIRS.some((prefix) => relativePath.startsWith(prefix)) ||
				SKIPPED_PREFIX_PATTERNS.some((pattern) => pattern.test(relativePath)) ||
				isDevLibFile ||
				skipFiles.has(relativePath)
			) {
				skipped += 1
				continue
			}
			const destination = join(runtimeRoot, 'usr', relativePath)
			mkdirSync(dirname(destination), { recursive: true })
			cpSync(absolute, destination, { preserveTimestamps: true })
			// cpSync 不保留 mode，显式对齐 deb 里的可执行位（tar 条目权限位的唯一来源）。
			chmodSync(destination, statSync(absolute).mode & 0o7777)
			files += 1
		}
	}
	walk(prefixRoot, '')
	log(`usr/: ${files} 个文件（${links} 个符号链接稍后物化，${skipped} 个文件不进包）`)
}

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
		if (target.startsWith(TERMUX_PREFIX)) {
			target = join(prefixRoot, target.slice(TERMUX_PREFIX.length))
		} else if (!target.startsWith('/')) {
			target = resolve(dirname(current), target)
		}
		current = target
	}
	return null
}

/** prefix 源树内的路径（含 prefixRoot 自身）。 */
function isUnderPrefix(path, prefixRoot) {
	return path === prefixRoot || path.startsWith(prefixRoot + sep)
}

/**
 * 把 prefix 源树的符号链接物化进运行树：tar 直接携带链接，安装器不再需要单独的 LINK 清单。
 *
 * 和原来生成清单时的判定一致：目标被裁剪（不进包）的链接跳过；写死 Termux 假前缀的绝对目标
 * 改成相对路径，否则装到 App 私有目录后是断链。这一步要在全部内容就位之后做（目标可能由
 * 后面的安装步骤产生），所以调用点放在拼装末尾、打包之前。
 */
export function materializePrefixLinks({ prefixRoot, runtimeRoot }) {
	let created = 0
	let skipped = 0
	const walk = (dir, rel) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const absolute = join(dir, entry.name)
			const relativePath = rel ? `${rel}/${entry.name}` : entry.name
			if (entry.isSymbolicLink()) {
				const installedPath = `usr/${relativePath}`
				// 父目录没进包的链接本来就不该登记（例如 include/ 下的头文件链接）。
				if (!existsSync(dirname(join(runtimeRoot, installedPath)))) {
					skipped += 1
					continue
				}
				const canonical = resolvePrefixLink(absolute, prefixRoot)
				if (canonical === null) {
					skipped += 1
					continue
				}
				// 只校验 prefix 内的目标；prefix 外的系统路径原样保留。
				if (canonical === prefixRoot || canonical.startsWith(prefixRoot + sep)) {
					if (!existsSync(join(runtimeRoot, `usr/${relative(prefixRoot, canonical)}`))) {
						skipped += 1
						continue
					}
				}
				let target = readlinkSync(absolute)
				// Termux 包里有少量链接写死 $PREFIX 绝对路径，装到我们的 prefix 后要改成相对路径。
				if (target.startsWith(TERMUX_PREFIX)) {
					target = relative(dirname(installedPath), `usr/${target.slice(TERMUX_PREFIX.length)}`)
				}
				const destination = join(runtimeRoot, installedPath)
				mkdirSync(dirname(destination), { recursive: true })
				symlinkSync(target, destination)
				created += 1
				continue
			}
			if (entry.isDirectory()) walk(absolute, relativePath)
		}
	}
	walk(prefixRoot, '')
	log(`usr/ 链接：${created} 个已物化，${skipped} 个目标已裁剪跳过`)
	return created
}

/** 只读到程序头表为止，避免为了判断类型把几百 MB 的文件整个读进内存。 */
function readAt(path, position, length) {
	const buffer = Buffer.alloc(length)
	const fd = openSync(path, 'r')
	try {
		const read = readSync(fd, buffer, 0, length, position)
		return buffer.subarray(0, read)
	} finally {
		closeSync(fd)
	}
}

/** 是否有 PT_DYNAMIC：静态链接的 ELF（例如 proot 的 loader）没有 .dynamic，patchelf 会直接报错。 */
function hasDynamicSegment(path) {
	const header = readAt(path, 0, 64)
	if (header.length < 64) return false
	const phoff = Number(header.readBigUInt64LE(32))
	const phentsize = header.readUInt16LE(54)
	const phnum = header.readUInt16LE(56)
	if (phoff === 0 || phentsize < 56 || phnum === 0) return false
	const table = readAt(path, phoff, Math.min(phnum, 64) * phentsize)
	for (let index = 0; index < phnum; index++) {
		const offset = index * phentsize
		if (offset + 4 > table.length) break
		if (table.readUInt32LE(offset) === 2) return true
	}
	return false
}

function isElf(path) {
	let fd
	try {
		fd = readFileSync(path).subarray(0, 4)
	} catch {
		return false
	}
	return fd.equals(ELF_MAGIC)
}

/**
 * 16 KB 页设备要求原生程序 LOAD 段按 0x4000 对齐；4 KB 对齐的 .so/可执行文件在
 * 这类设备上会被 linker 拒绝加载（不是装不上）。构建期全量扫描，防同类回退。
 */
export const ELF_PAGE_ALIGNMENT = 0x4000

/**
 * 允许清单只放这两个：它们不参与启动/不加载，改不了也别让扫描误报。
 * - libandroid-spawn.so：只有 named（BIND 工具）用，产品不跑；
 * - pi 的 linux-x64/*.node：x64 预编译产物，arm64 设备不会加载。
 */
export const ELF_ALIGNMENT_ALLOWLIST = [
  /^usr\/lib\/libandroid-spawn\.so$/,
  /^pi\/node_modules\/.+\/prebuilds\/linux-x64\/.+\.node$/,
]

/** 读 ELF 的 LOAD 段对齐值；不是 ELF 返回 null。用头 64 字节 + program header 定位，不整文件读。 */
export function readElfLoadAligns(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    const header = Buffer.alloc(64)
    if (readSync(fd, header, 0, 64, 0) < 64) return null
    if (!header.subarray(0, 4).equals(ELF_MAGIC)) return null
    // 只检查 64 位小端 ELF：32 位制品（如 proot 的 loader32）在 arm64 设备上不加载；
    // ET_REL（.o 目标文件）没有 LOAD 段，也不参与加载。
    if (header[4] !== 2 || header[5] !== 1) return null
    if (header.readUInt16LE(16) === 1) return null
    const phoff = Number(header.readBigUInt64LE(32))
    const phentsize = header.readUInt16LE(54)
    const phnum = header.readUInt16LE(56)
    if (phentsize < 56 || phnum === 0) return []
    const ph = Buffer.alloc(phentsize)
    const aligns = []
    for (let index = 0; index < phnum; index += 1) {
      if (readSync(fd, ph, 0, phentsize, phoff + index * phentsize) < phentsize) break
      if (ph.readUInt32LE(0) !== 1) continue
      aligns.push(Number(ph.readBigUInt64LE(48)))
    }
    return aligns
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** 扫一棵树里的所有 ELF，返回没对齐的问题（相对路径 + 实际对齐值）。 */
export function verifyElfAlignment({ root, allowlist = ELF_ALIGNMENT_ALLOWLIST }) {
  const problems = []
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const relPath = rel ? rel + '/' + entry.name : entry.name
      const absolute = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(absolute, relPath)
        continue
      }
      if (!entry.isFile()) continue
      const aligns = readElfLoadAligns(absolute)
      if (aligns === null) continue
      if (allowlist.some((pattern) => pattern.test(relPath))) continue
      if (aligns.length === 0) {
        problems.push('ELF 没有解析到 LOAD 段：' + relPath)
        continue
      }
      const bad = aligns.filter((align) => align < ELF_PAGE_ALIGNMENT)
      if (bad.length > 0) {
        problems.push(
          'ELF 没有 16 KB 对齐：' + relPath + '（' + bad.map((align) => '0x' + align.toString(16)).join(', ') + '）',
        )
      }
    }
  }
  walk(root, '')
  return problems
}

/** 解包 bootstrap 到临时目录后做同样的对齐扫描（bootstrap 里有 bash/apt/dpkg 等）。 */
export function verifyBootstrapAlignment({ zipPath }) {
  const temp = mkdtempSync(join(tmpdir(), 'bee-bootstrap-align-'))
  try {
    const result = spawnSync('unzip', ['-q', '-o', zipPath, '-d', temp], { encoding: 'utf8' })
    if (result.status !== 0) {
      return ['无法解包 bootstrap 做对齐检查：' + (result.stderr ?? '').trim()]
    }
    return verifyElfAlignment({ root: temp, allowlist: [] }).map((problem) =>
      problem.replace(/^ELF /, 'bootstrap ELF '),
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

/**

 * Termux 前缀被搬进 App 私有目录后，二进制的 RUNPATH 不能再用编译期的
 * `/data/data/com.termux/files/usr/lib`（宿主上不存在），改成 `$ORIGIN` 相对路径。
 *
 * 但 `$ORIGIN` 只在「程序在 guest 里的位置就是它真实位置」时成立。兼容层会把个别 bionic
 * 二进制绑到 guest 的 FHS 路径上（`<core>/bin/env` → `/usr/bin/env`，`…/bin/bash` → `/bin/bash`），
 * 而 `env` 又是 coreutils 的软链——proot 按 bind 源的真实文件反查，**整个 coreutils 在 guest 里
 * 的身份都会变成 /usr/bin/env**，于是 `$ORIGIN/../lib` 落到 sysroot 的 `/usr/lib`（只有 Debian
 * glibc 库），bionic 的 `libandroid-support.so` 找不到，`ls`/`cat`/`npm` 一起报
 * `CANNOT LINK EXECUTABLE`。
 *
 * 所以给 **bionic** 二进制追加一条假前缀兜底：原生执行时 `$ORIGIN` 第一顺位命中、行为不变；
 * 在 proot 里被摆到任意 guest 路径时，兜底由 proot 翻译到当前跑法的真实前缀（外部跑法 → 核心
 * lib、用户前缀跑法 → 用户前缀 lib、Termux 根 → rootfs lib）。
 *
 * 非 bionic（glibc/musl）**不能**加这条：它们会去假前缀里找到 bionic 的 `libz`/`libcrypto`，
 * 变成另一种加载错误。判不出或两边都命中时直接失败，不猜。
 */
const GUEST_LIB_FALLBACK = '/data/data/com.termux/files/usr/lib'
/** bionic 的正标记。只按单一特征判会漏：libicudata 既没有 android note 也没有 NEEDED，只有假前缀 RUNPATH。 */
const BIONIC_NEEDED = new Set(['libc.so', 'libdl.so', 'libm.so', 'libandroid-support.so', 'libc++_shared.so', 'liblog.so'])
const BIONIC_INTERP = new Set(['/system/bin/linker64', '/system/bin/linker'])
/** 外来 Linux 的正标记（Debian glibc / musl）。 */
const FOREIGN_NEEDED = new Set(['libc.so.6', 'libc.musl-aarch64.so.1'])
const FOREIGN_INTERP = new Set(['/lib/ld-linux-aarch64.so.1', '/lib/ld-musl-aarch64.so.1'])

function align4(value) {
	return (value + 3) & ~3
}

/**
 * 读 ELF 里与「怎么加载」有关的信息：interp、NEEDED、RUNPATH/RPATH、是否带 Android note。
 * 只读程序头表、动态段和必要的字符串表，不整文件读（node 这类几十 MB 的二进制）。
 * 非 64 位小端返回 { bits: 0 }，由调用方按「不支持」处理。
 */
export function readElfDynamicInfo(path) {
	let fd
	try {
		fd = openSync(path, 'r')
		const header = Buffer.alloc(64)
		if (readSync(fd, header, 0, 64, 0) < 64) return null
		if (!header.subarray(0, 4).equals(ELF_MAGIC)) return null
		if (header[4] !== 2 || header[5] !== 1) {
			return { bits: 0, interp: '', needed: [], runpath: '', hasAndroidNote: false }
		}
		const phoff = Number(header.readBigUInt64LE(32))
		const phentsize = header.readUInt16LE(54)
		const phnum = header.readUInt16LE(56)
		if (phentsize < 56 || phnum === 0) return null
		const ph = Buffer.alloc(phentsize)
		const loads = []
		const dynamicSegments = []
		const noteSegments = []
		let interp = ''
		for (let index = 0; index < phnum; index += 1) {
			if (readSync(fd, ph, 0, phentsize, phoff + index * phentsize) < phentsize) break
			const type = ph.readUInt32LE(0)
			const offset = Number(ph.readBigUInt64LE(8))
			const vaddr = Number(ph.readBigUInt64LE(16))
			const filesz = Number(ph.readBigUInt64LE(32))
			if (type === 1) loads.push({ offset, vaddr, filesz })
			else if (type === 2) dynamicSegments.push({ offset, filesz })
			else if (type === 4) noteSegments.push({ offset, filesz })
			else if (type === 3 && filesz > 0 && filesz <= 4096) {
				const buffer = readAt(path, offset, filesz)
				interp = buffer.toString('utf8').replace(/\0+$/, '')
			}
		}

		const neededOffsets = []
		let runpathOffset = null
		let strtabAddress = 0
		let strtabSize = 0
		for (const segment of dynamicSegments) {
			const count = Math.min(Math.floor(segment.filesz / 16), 4096)
			if (count <= 0) continue
			const buffer = readAt(path, segment.offset, count * 16)
			for (let at = 0; at + 16 <= buffer.length; at += 16) {
				const tag = Number(buffer.readBigInt64LE(at))
				const value = Number(buffer.readBigUInt64LE(at + 8))
				if (tag === 0) break
				if (tag === 1) neededOffsets.push(value)
				else if ((tag === 29 || tag === 15) && runpathOffset === null) runpathOffset = value
				else if (tag === 5) strtabAddress = value
				else if (tag === 10) strtabSize = value
			}
		}

		let strings = Buffer.alloc(0)
		const strtabLoad = loads.find(
			(load) => strtabAddress >= load.vaddr && strtabAddress < load.vaddr + Math.max(load.filesz, 1),
		)
		if (strtabLoad !== undefined && strtabSize > 0 && strtabSize <= 4 * 1024 * 1024) {
			const fileOffset = strtabAddress - strtabLoad.vaddr + strtabLoad.offset
			strings = readAt(path, fileOffset, strtabSize)
		}
		const stringAt = (offset) => {
			if (offset === null || offset < 0 || offset >= strings.length) return ''
			const end = strings.indexOf(0, offset)
			return strings.toString('utf8', offset, end === -1 ? strings.length : end)
		}

		let hasAndroidNote = false
		for (const segment of noteSegments) {
			const buffer = readAt(path, segment.offset, Math.min(segment.filesz, 64 * 1024))
			let at = 0
			while (at + 12 <= buffer.length) {
				const namesz = buffer.readUInt32LE(at)
				const descsz = buffer.readUInt32LE(at + 4)
				const nameStart = at + 12
				const nameEnd = nameStart + namesz
				if (namesz === 0 || nameEnd > buffer.length) break
				if (buffer.toString('utf8', nameStart, nameEnd).replace(/\0+$/, '') === 'Android') hasAndroidNote = true
				at = nameStart + align4(namesz) + align4(descsz)
			}
		}

		return {
			bits: 64,
			interp,
			needed: neededOffsets.map((offset) => stringAt(offset)).filter((name) => name !== ''),
			runpath: stringAt(runpathOffset),
			hasAndroidNote,
		}
	} catch {
		return null
	} finally {
		if (fd !== undefined) closeSync(fd)
	}
}

/** 按正标记判定 ELF 属于 bionic 还是外来 glibc/musl；两边都命中或都不命中都算判不出。 */
export function classifyElf(info) {
	const bionic = []
	const foreign = []
	if (BIONIC_INTERP.has(info.interp)) bionic.push('interp:' + info.interp)
	if (info.hasAndroidNote) bionic.push('android-note')
	if (info.needed.some((name) => BIONIC_NEEDED.has(name))) bionic.push('needed')
	if (info.runpath.includes('/data/data/com.termux/files/usr')) bionic.push('runpath:fake-prefix')
	if (FOREIGN_INTERP.has(info.interp)) foreign.push('interp:' + info.interp)
	if (info.needed.some((name) => FOREIGN_NEEDED.has(name))) foreign.push('needed')
	if (bionic.length > 0 && foreign.length > 0) return { kind: 'ambiguous', bionic, foreign }
	if (bionic.length > 0) return { kind: 'bionic', bionic, foreign }
	if (foreign.length > 0) return { kind: 'foreign', bionic, foreign }
	return { kind: 'unknown', bionic, foreign }
}

/**
 * 重写核心前缀里每个 ELF 的 RUNPATH，并逐条回读断言（不抽检）。
 *
 * 为什么逐条断言：这是「原生能跑 / proot 里也能跑」的唯一不变量。以前只写 `$ORIGIN`，
 * 一旦某个二进制被摆到 guest 外来路径就整类挂；现在 bionic 带兜底、非 bionic 不带，
 * 任何一条与期望不符都在构建期失败，不留到真机上。
 */
export function patchElfRpaths({ runtimeRoot }) {
	const libDir = join(runtimeRoot, 'usr/lib')
	const counts = { bionic: 0, foreign: 0, skipped: 0 }
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const absolute = join(dir, entry.name)
			if (entry.isDirectory()) {
				walk(absolute)
				continue
			}
			if (!entry.isFile()) continue
			if (!isElf(absolute)) continue
			// 只处理可执行文件（ET_EXEC）与共享库（ET_DYN）：.o 这类 ET_REL 没有 RUNPATH，
			// patchelf 会报 wrong ELF type（python 的 config 目录里就有）。
			const header = readFileSync(absolute).subarray(0, 18)
			const elfType = header.readUInt16LE(16)
			if (elfType !== 2 && elfType !== 3) {
				counts.skipped += 1
				continue
			}
			if (!hasDynamicSegment(absolute)) {
				// 静态链接（proot 的 loader 就是这种）：没有 .dynamic，patchelf 无从下手。
				counts.skipped += 1
				continue
			}
			const info = readElfDynamicInfo(absolute)
			if (info === null) fail(`无法解析 ELF 头：${absolute}`)
			if (info.bits !== 64) fail(`只支持 64 位小端 ELF，遇到不支持的制品：${absolute}`)
			const verdict = classifyElf(info)
			if (verdict.kind !== 'bionic' && verdict.kind !== 'foreign') {
				fail(
					`无法判定 ELF 是 bionic 还是 glibc/musl（${verdict.kind}）：${absolute}\n` +
						`  interp=${info.interp || '<none>'}\n` +
						`  needed=${info.needed.join(',') || '<none>'}\n` +
						`  runpath=${info.runpath || '<none>'}\n` +
						`  命中 bionic=[${verdict.bionic.join(', ')}] foreign=[${verdict.foreign.join(', ')}]`,
				)
			}
			const rel = relative(dirname(absolute), libDir)
			const origin = rel === '' ? '$ORIGIN' : `$ORIGIN/${rel.split('\\').join('/')}`
			const rpath = verdict.kind === 'bionic' ? `${origin}:${GUEST_LIB_FALLBACK}` : origin
			const result = spawnSync('patchelf', ['--set-rpath', rpath, absolute], { encoding: 'utf8' })
			if (result.error) throw result.error
			if (result.status !== 0) fail(`patchelf 失败：${absolute}\n${result.stderr}`)
			const printed = spawnSync('patchelf', ['--print-rpath', absolute], { encoding: 'utf8' })
			if (printed.error) throw printed.error
			if (printed.status !== 0) fail(`patchelf --print-rpath 失败：${absolute}\n${printed.stderr}`)
			const actual = printed.stdout.trim()
			if (actual !== rpath) {
				fail(`RUNPATH 与期望不符：${absolute}\n  期望 ${rpath}\n  实际 ${actual}`)
			}
			counts[verdict.kind] += 1
		}
	}
	walk(join(runtimeRoot, 'usr'))
	log(
		`patchelf: 重写 ${counts.bionic + counts.foreign} 个 ELF 的 RUNPATH` +
			`（bionic ${counts.bionic} 带假前缀兜底、非 bionic ${counts.foreign}、跳过 ${counts.skipped}）`,
	)
}

function listFiles(dir, rel = '') {
	const output = []
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith('.')) continue
		const relativePath = rel ? `${rel}/${entry.name}` : entry.name
		const absolute = join(dir, entry.name)
		if (entry.isDirectory()) output.push(...listFiles(absolute, relativePath))
		else if (entry.isFile()) output.push(relativePath)
	}
	return output
}

/**
 * 构建后的守卫：缺口文件、断链、可执行位、兼容层与工具链。
 */
export function verifyRuntime({ runtimeRoot, lock }) {
	const problems = []
	const tree = walkTreeEntries(runtimeRoot)

	const drizzleDir = join(runtimeRoot, 'server/drizzle')
	if (!existsSync(drizzleDir)) problems.push('server/drizzle 不存在')

	// 归档直接携带链接；逐条解析相对目标，断链在构建期就拦下来（绝对系统路径不归我们管）。
	for (const entry of tree) {
		if (entry.kind !== 'l') continue
		const absolute = join(runtimeRoot, entry.path)
		const target = readlinkSync(absolute)
		if (target.startsWith('/')) continue
		const resolved = resolve(dirname(absolute), target)
		let ok = existsSync(resolved)
		if (!ok) {
			try {
				ok = existsSync(realpathSync(resolved))
			} catch {
				ok = false
			}
		}
		if (!ok) problems.push(`符号链接目标不存在：${entry.path} -> ${target}`)
	}

	// ccusage 的 --timezone 需要 IANA 区域文件；TZDIR 指向这里，缺了会在报表里变成解析错误。
	for (const path of ['usr/share/zoneinfo/Asia/Shanghai', 'usr/share/zoneinfo/UTC']) {
		if (!existsSync(join(runtimeRoot, path))) problems.push('缺少时区数据：' + path)
	}

	for (const path of REQUIRED_EXECUTABLES) {
		const absolute = join(runtimeRoot, path)
		if (!existsSync(absolute)) problems.push(`缺少可执行文件：${path}`)
		else if ((statSync(absolute).mode & 0o111) === 0) problems.push(`文件不可执行：${path}`)
	}

	for (const path of REQUIRED_RUNTIME_FILES) {
		const absolute = join(runtimeRoot, path)
		if (!existsSync(absolute)) problems.push(`缺少运行时文件：${path}`)
		else if (statSync(absolute).size === 0) problems.push(`运行时文件为空：${path}`)
	}

	/*
	 * 种子 zip 必须自带 PG_VERSION 与 global/pg_control：首启解包后先校验这两项再 rename，
	 * 包里缺了会在设备上报「种子不完整」。在构建期先拦，别让坏包流到设备。
	 */
	const seedZip = join(runtimeRoot, 'db/seed.zip')
	if (existsSync(seedZip)) {
		const version = spawnSync('unzip', ['-p', seedZip, 'PG_VERSION'], { encoding: 'utf8' })
		const versionText = (version.stdout ?? '').trim()
		if (version.status !== 0 || versionText !== '18') {
			problems.push('db/seed.zip 的 PG_VERSION 缺失或不是 18：' + versionText)
		}
		const listing = spawnSync('unzip', ['-l', seedZip, 'global/pg_control'], { encoding: 'utf8' })
		const controlLine = (listing.stdout ?? '')
			.split('\n')
			.find((item) => item.includes('global/pg_control'))
		const controlSize = controlLine === undefined ? 0 : Number(controlLine.trim().split(/\s+/)[0])
		if (listing.status !== 0 || !Number.isFinite(controlSize) || controlSize < 8192) {
			problems.push('db/seed.zip 的 global/pg_control 缺失或过小')
		}
	}

	/*
	 * usr/bin/env 是 coreutils 的软链，安装后必须能从运行树解析到可执行文件；缺了所有
	 * `#!/usr/bin/env …` 脚本都会 bad interpreter。
	 */
	const envPath = join(runtimeRoot, 'usr/bin/env')
	if (!existsSync(envPath)) {
		problems.push('缺少 usr/bin/env（#!/usr/bin/env 脚本的解释器）')
	} else if ((statSync(envPath).mode & 0o111) === 0) {
		problems.push('usr/bin/env 不可执行')
	}

	// Pi 入口是运行树里的软链，必须解析到 Pi 自带的 cli.js。
	const piPath = join(runtimeRoot, 'usr/bin/pi')
	const piInfo = lstatSync(piPath, { throwIfNoEntry: false })
	if (!piInfo || !piInfo.isSymbolicLink()) {
		problems.push('usr/bin/pi 不是软链（Pi 入口必须是软链）')
	} else {
		const piTarget = readlinkSync(piPath)
		const piResolved = resolve(dirname(piPath), piTarget)
		let canonical = null
		try {
			canonical = realpathSync(piResolved)
		} catch {
			canonical = null
		}
		if (!existsSync(piResolved)) problems.push(`Pi 入口软链目标不存在：usr/bin/pi -> ${piTarget}`)
		else if (!canonical || !canonical.endsWith('/dist/bundle/cli.js')) {
			problems.push(`Pi 入口软链没有指向 cli.js：usr/bin/pi -> ${piTarget}`)
		}
	}

	// 兼容层：proot + loader、最小 glibc 运行库、补丁版 termux-exec、linux-run。
	for (const path of [
		'usr/bin/proot',
		'usr/libexec/proot/loader',
		'usr/lib/bee-sysroot/usr/lib/ld-linux-aarch64.so.1',
		'usr/lib/bee-sysroot/usr/lib/ld-musl-aarch64.so.1',
		'usr/lib/bee-sysroot/usr/lib/aarch64-linux-gnu/libc.so.6',
		'usr/lib/bee-sysroot/etc/nsswitch.conf',
		'usr/lib/bee-sysroot/usr/bin/bee-selfcheck',
		'usr/lib/bee-sysroot/etc/ssl/certs/ca-certificates.crt',
		'usr/lib/bee-sysroot/usr/lib/ssl/cert.pem',
	]) {
		if (!existsSync(join(runtimeRoot, path))) problems.push(`缺少兼容层文件：${path}`)
	}
	const shim = join(runtimeRoot, 'usr/lib/libtermux-exec-direct-ld-preload.so')
	if (!existsSync(shim)) {
		problems.push('缺少兼容层 shim：usr/lib/libtermux-exec-direct-ld-preload.so')
	} else if (!readFileSync(shim).includes('bee-exec')) {
		problems.push('termux-exec shim 不是补丁版本（缺 bee-exec 标记）')
	}
	const nodeShim = join(runtimeRoot, 'usr/lib/bee-node-linux-shim.cjs')
	if (!existsSync(nodeShim)) {
		problems.push('缺少安装期 Node 平台 shim：usr/lib/bee-node-linux-shim.cjs')
	} else if (!readFileSync(nodeShim, 'utf8').includes("value: 'linux'")) {
		problems.push('Node 平台 shim 内容不对（没把 platform 改成 linux）')
	}
	if (!existsSync(join(runtimeRoot, 'usr/lib/libtalloc.so.2'))) {
		problems.push('缺少 proot 依赖库：usr/lib/libtalloc.so.2')
	}

	if (!lock || !lock.vision || !Array.isArray(lock.vision.models)) {
		throw new Error('verifyRuntime 需要 lock.vision.models：不允许跳过模型校验')
	}
	for (const model of lock.vision.models) {
		const absolute = join(runtimeRoot, 'usr/share/vision/models', model.file)
		if (!existsSync(absolute)) problems.push(`缺少模型：usr/share/vision/models/${model.file}`)
		else if (statSync(absolute).size !== model.size) problems.push(`模型大小不符：${model.file}`)
	}

	if (!existsSync(join(runtimeRoot, 'usr/bin/bunx'))) {
		problems.push('缺少 usr/bin/bunx（Bun 按 argv[0] 结尾判断 bunx）')
	}
	const bunPath = join(runtimeRoot, 'usr/bin/bun')
	if (!existsSync(bunPath)) problems.push('缺少 usr/bin/bun（libbun launcher）')
	else {
		const bunSize = statSync(bunPath).size
		if (bunSize >= BUN_LAUNCHER_MAX_BYTES) {
			problems.push(`usr/bin/bun 有 ${bunSize} 字节：Termux 的 bun 没被 launcher 替换掉`)
		}
	}

	// 手机服务端版 Agent 的首批工具链（44613）：缺任何一个，手机上都干不了活。
	// 符号链接（npm/python3/pip）现在就在运行树里，existsSync 会跟随链接判目标。
	// 内置技能：SKILL.md 是入口，参考文档由 Agent 按需加载；缺一个都算打包漏文件。
	for (const path of [
		'skills/android-runtime/SKILL.md',
		'skills/android-browser/SKILL.md',
		'skills/android-device-control/SKILL.md',
		'skills/android-device-control/references/device-control.md',
		'skills/android-device-control/scripts/adb-device.sh',
		'skills/android-device-control/scripts/type-text.sh',
		'skills/android-device-control/references/install.md',
		'skills/android-dev/SKILL.md',
		'skills/android-dev/scripts/env.sh',
		'skills/android-dev/scripts/build-native-apk.sh',
		'skills/android-dev/scripts/build-capacitor-apk.sh',
		'skills/rust-dev/SKILL.md',
		'skills/go-dev/SKILL.md',
	]) {
		if (!existsSync(join(runtimeRoot, path))) problems.push(`缺少内置技能文件：${path}`)
	}

	for (const required of [
		'usr/bin/npm',
		'usr/bin/python3',
		'usr/bin/pip',
		'usr/bin/ssh',
		'usr/bin/gh',
		'usr/bin/dig',
		'usr/bin/browser',
		'usr/bin/screen',
	]) {
		if (!existsSync(join(runtimeRoot, required))) {
			problems.push(`缺少必需工具：${required}`)
		}
	}
	const adbVersion = join(runtimeRoot, 'usr/bin/adb')
	if (existsSync(adbVersion)) {
		// adb 是动态链接的，缺库时 available() 仍为 true 但真执行会失败；这里至少确认依赖库都在。
		const needed = readElfNeeded(adbVersion)
		const present = new Set(readdirSync(join(runtimeRoot, 'usr/lib')))
		const systemLibs = new Set(['libc.so', 'liblog.so', 'libdl.so', 'libm.so', 'libz.so', 'libandroid.so', 'libstdc++.so'])
		for (const name of needed) {
			if (present.has(name) || systemLibs.has(name)) continue
			// 版本化 soname 是运行树里的软链（例如 libz.so.1 -> libz.so.1.3.2），existsSync 已跟随。
			if (existsSync(join(runtimeRoot, 'usr/lib', name))) continue
			problems.push(`adb 依赖的库不在运行时里：${name}`)
		}
	}

	problems.push(...verifyElfAlignment({ root: runtimeRoot }))

	if (problems.length > 0) {
		fail([`运行时产物校验失败：${runtimeRoot}`, ...problems.map((p) => `  - ${p}`)].join('\n'))
	}
	log(`校验通过：运行树 ${tree.length} 个条目，迁移 ${listFiles(drizzleDir).length} 个`)
	return { entries: tree.length }
}

function readElfNeeded(path) {
	const output = spawnSync('readelf', ['-d', path], { encoding: 'utf8' })
	if (output.status !== 0) return []
	return [...output.stdout.matchAll(/\((?:NEEDED)\).*?\[(.*?)\]/g)].map((m) => m[1])
}

/** 解出 ccusage 静态二进制与 LICENSE；归档来自 npm 的 @ccusage/ccusage-linux-arm64。 */
function installCcusage({ runtimeRoot, archivePath }) {
	const temp = mkdtempSync(join(tmpdir(), 'bee-ccusage-'))
	try {
		run('tar', ['-xzf', archivePath, '-C', temp])
		const binary = join(temp, 'package/bin/ccusage')
		const license = join(temp, 'package/LICENSE')
		if (!existsSync(binary)) fail('ccusage 归档缺少 package/bin/ccusage：' + archivePath)
		if (!existsSync(license)) fail('ccusage 归档缺少 package/LICENSE：' + archivePath)
		mkdirSync(join(runtimeRoot, 'usr/bin'), { recursive: true })
		copyFileSync(binary, join(runtimeRoot, 'usr/bin/ccusage'))
		chmodSync(join(runtimeRoot, 'usr/bin/ccusage'), 0o755)
		const licenseDir = join(runtimeRoot, 'usr/share/licenses/ccusage')
		mkdirSync(licenseDir, { recursive: true })
		copyFileSync(license, join(licenseDir, 'LICENSE'))
	} finally {
		rmSync(temp, { recursive: true, force: true })
	}
}

/**
 * 安装 IANA zoneinfo。
 *
 * Android 只有 /system/usr/share/zoneinfo/{tzdata,tz_version}（自有紧凑格式），没有 IANA 区域文件；
 * ccusage（Rust + jiff）解析 --timezone 时读 TZDIR 指向的目录，缺文件就报
 * "Invalid value for --timezone 'Asia/Shanghai'"。所以把 Debian 的 tzdata 解进运行时，
 * 并在 App 运行时环境里设 TZDIR（见 ServerRuntimeService.runtimeEnvironment）。
 */
function installTimezone({ runtimeRoot, debPath }) {
	const temp = mkdtempSync(join(tmpdir(), 'bee-tzdata-'))
	try {
		run('dpkg-deb', ['-x', debPath, temp])
		const source = join(temp, 'usr/share/zoneinfo')
		if (!existsSync(source)) fail('tzdata 包缺少 usr/share/zoneinfo：' + debPath)
		const target = join(runtimeRoot, 'usr/share/zoneinfo')
		rmSync(target, { recursive: true, force: true })
		mkdirSync(dirname(target), { recursive: true })
		// 不能用 cpSync：zoneinfo 里有符号链接（Asia/Shanghai 之类的别名），必须保留成链接，
		// 由 manifest 的 LINK 行在设备上重建，否则每个别名都变成一份重复数据。
		run('cp', ['-a', source, target])
	} finally {
		rmSync(temp, { recursive: true, force: true })
	}
}

export function assemble({
	runtimeRoot,
	webDir,
	assetsDir = DEFAULT_ASSETS_DIR,
	buildId = process.env.BEECODEAI_BUILD_ID,
	deployment = process.env.BEECODEAI_APP_ENV || 'prod',
	lock = readLock(),
}) {
	if (!buildId) fail('缺少 buildId（环境变量 BEECODEAI_BUILD_ID 或 --build-id）')
	if (!/^\d{14}-[0-9a-f]{12}$/.test(buildId)) fail(`buildId 格式不对：${buildId}`)
	if (!existsSync(webDir)) fail(`webapp 构建产物不存在：${webDir}`)

	log(`资产目录：${assetsDir}`)
	log(`解包缓存：${DEFAULT_BUILD_CACHE_DIR}`)
	const assets = verifyAssets({ assetsDir, lock })
	// bootstrap 放进 assets 根（不是 runtime/ 里）：安装器从 APK assets 直接解压，不进 manifest。
	// 只放官方 ZIP 压好的 .zip.zst 一份；官方 ZIP 本身留作构建校验和清单来源，不进包。
	const assetRoot = dirname(runtimeRoot)
	mkdirSync(assetRoot, { recursive: true })
	copyFileSync(assets.bootstrapZstdPath, join(assetRoot, 'termux-bootstrap.zip.zst'))
	rmSync(join(assetRoot, 'termux-bootstrap.zip'), { force: true })
	writeFileSync(join(assetRoot, 'termux-bootstrap.version'), `${lock.termuxBootstrap.version}\n`)
	writeFileSync(join(assetRoot, 'termux-bootstrap.exec.txt'), `${assets.bootstrapExecutables.join('\n')}\n`)
	writeFileSync(join(assetRoot, 'termux-bootstrap.check.txt'), `${assets.bootstrapCheckList.join('\n')}\n`)
	log(
		`Termux bootstrap：${lock.termuxBootstrap.version}（${Math.round(lock.termuxBootstrap.zstdSize / 1024 / 1024)} MB 压缩，${assets.bootstrapCheckList.length} 个自检条目）`,
	)
	rmSync(runtimeRoot, { recursive: true, force: true })
	mkdirSync(runtimeRoot, { recursive: true })

	log('构建 server（bun bundle）')
	run('bun', ['scripts/build-production.mjs', '--output', join(runtimeRoot, 'server/dist'), '--deployment', deployment, '--pglite-db', join(runtimeRoot, 'db')], {
		cwd: join(REPO_ROOT, 'server'),
		env: { ...process.env, BEECODEAI_BUILD_ID: buildId },
	})
	cpSync(join(REPO_ROOT, 'server/drizzle'), join(runtimeRoot, 'server/drizzle'), { recursive: true })
	cpSync(join(REPO_ROOT, 'server/package.json'), join(runtimeRoot, 'server/package.json'))

	// 制品清单随 APK 发布：只复制 metadata.json（几 KB），二进制不进包。
	// 服务端把 BEECODEAI_SERVER_ARTIFACTS_DIR 指到这个目录，所有读元数据的路径就统一到本 buildId 了。
	if (process.env.BEECODEAI_SKIP_ARTIFACTS === '1') {
		log('跳过制品清单（--without-artifacts）：该包不提供桌面安装')
	} else {
		const metadataPath = join(REPO_ROOT, 'build/server-artifacts', buildId, 'metadata.json')
		if (!existsSync(metadataPath)) {
			fail(
				`缺少 ${buildId} 的制品 metadata.json；请用 build-all --with-app-server 或 build-app-server --artifacts 同批构建`,
			)
		}
		const target = join(runtimeRoot, 'server-artifacts', buildId)
		mkdirSync(target, { recursive: true })
		cpSync(metadataPath, join(target, 'metadata.json'))
		log(`制品清单: ${buildId}`)
	}

	log('构建 daemon（bun JS bundle）')
	run('bun', ['scripts/build-production.mjs', '--bundle-dir', join(runtimeRoot, 'daemon')], {
		cwd: join(REPO_ROOT, 'daemon'),
		env: { ...process.env, BEECODEAI_BUILD_ID: buildId },
	})

	// webapp 构建产物不再复制进 runtime：App 的 WebView 用 APK 里的 assets/public，
	// Server 的静态目录（runtime/web）由安装器在首装时从同一份 assets/public 复制出来，
	// WEB_ROOT 仍指向 runtime/web（省一份 APK 副本，解包后的磁盘占用不变）。

	// 内置技能随 runtime 一起进 APK；ServerRuntimeService 在 data/home 建好后复制到 ~/.agents/skills。
	log('复制内置技能')
	cpSync(join(REPO_ROOT, 'deploy/android-runtime/skills'), join(runtimeRoot, 'skills'), { recursive: true })

	const prefixRoot = extractPrefix({ debs: assets.debs, lock, cacheRoot: DEFAULT_BUILD_CACHE_DIR })
	// android-tools 整包只取 bin/adb（fastboot/lpmake 等在手机上用不到，notices 也只登记 bin/adb）。
	const androidTools = assets.debs.find((entry) => entry.package === 'android-tools')
	const skipFiles = androidTools ? androidToolsSkipList({ debPath: androidTools.path }) : new Set()
	if (skipFiles.size > 0) log(`android-tools: 只保留 bin/adb，跳过 ${skipFiles.size} 个文件`)
	copyPrefixFiles({ prefixRoot, runtimeRoot, skipFiles })
	patchElfRpaths({ runtimeRoot })

	log('安装最小 glibc 运行库（sysroot）')
	installSysroot({
		runtimeRoot,
		debs: assets.sysrootDebs,
		caCert: assets.debs.find((entry) => entry.package === 'ca-certificates'),
		cacheRoot: DEFAULT_BUILD_CACHE_DIR,
	})
	installNativePrebuilt({ runtimeRoot, prefixRoot, lock })

	log('安装 ccusage')
	installCcusage({ runtimeRoot, archivePath: assets.ccusagePath })

	log('安装时区数据')
	installTimezone({ runtimeRoot, debPath: assets.tzdataPath })

	log('解包 Pi 运行时')
	run('tar', ['--zstd', '-xf', assets.piPath, '-C', runtimeRoot])
	prunePiRuntime({ runtimeRoot })

	log('安装 vision 命令与模型')
	installVision({ runtimeRoot, visionModels: assets.visionModels })

	log('安装 browser 管理命令')
	installBrowser({ runtimeRoot })

	log('安装 screen 命令')
	installScreen({ runtimeRoot })

	log('构建 Android jar（screen-service / vtree）')
	installAndroidJars({ runtimeRoot })

	cpSync(join(dirname(fileURLToPath(import.meta.url)), 'zstd-jni-licenses'),
		join(runtimeRoot, 'usr/share/licenses/zstd-jni'), { recursive: true })
	cpSync(join(dirname(fileURLToPath(import.meta.url)), 'commons-compress-licenses'),
		join(runtimeRoot, 'usr/share/licenses/commons-compress'), { recursive: true })

	log('物化 prefix 符号链接')
	materializePrefixLinks({ prefixRoot, runtimeRoot })

	// 下面三步只往清单追加条目（shim 的 Pi 入口、Meilisearch、libbun），不会再重生成清单。
	log('安装 libandroid-shmem 与 Pi 入口')
	runCapture(process.execPath, [join(REPO_ROOT, 'webapp/scripts/install-runtime-shim.mjs'), '--runtime', runtimeRoot])

	log('安装 Meilisearch 产物')
	runCapture(process.execPath, [
		join(REPO_ROOT, 'deploy/meilisearch-android/install.mjs'),
		'--runtime',
		runtimeRoot,
		'--artifact',
		assets.meiliArtifact,
	])

	log('安装 libbun 产物（launcher + 运行时 + ART 宿主）')
	runCapture(process.execPath, [
		join(REPO_ROOT, 'deploy/libbun/install.mjs'),
		'--runtime',
		runtimeRoot,
		'--artifact-dir',
		assets.libbunDir,
	])

	// 启动自愈清单要在全部资产就位后生成（shim/Meilisearch/libbun 之后）。
	log('生成启动自愈清单')
	const integrityOutput = runCapture(process.execPath, [
		join(REPO_ROOT, 'webapp/scripts/build-runtime-integrity.mjs'),
		'--runtime',
		runtimeRoot,
	])
	log(integrityOutput.trim())
	if (!existsSync(join(runtimeRoot, 'integrity.json'))) {
		fail('缺少启动自愈清单：' + join(runtimeRoot, 'integrity.json'))
	}

	verifyRuntime({ runtimeRoot, lock })
	return { runtimeRoot }
}

/** 把运行树打成一个 tar.zst；安装器和自愈都只认这一个制品。 */
export function packRuntimeAssets(runtimeRoot) {
	const assetsRoot = dirname(runtimeRoot)
	const archiveName = 'runtime.tar.zst'
	const stage = mkdtempSync(join(assetsRoot, '.runtime-pack-'))
	try {
		const packed = join(stage, 'runtime')
		mkdirSync(packed)
		copyFileSync(join(runtimeRoot, 'integrity.json'), join(packed, 'integrity.json'))
		const tarPath = join(stage, 'runtime.tar')
		run('tar', ['-C', runtimeRoot, '--format=gnu', '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--exclude=integrity.json', '-cf', tarPath, '.'])
		const entries = verifyPackedArchive({ runtimeRoot, tarPath })
		run('zstd', ['-q', '-T4', '-19', tarPath, '-o', join(stage, archiveName)])
		rmSync(runtimeRoot, { recursive: true })
		renameSync(packed, runtimeRoot)
		renameSync(join(stage, archiveName), join(assetsRoot, archiveName))
		const size = statSync(join(assetsRoot, archiveName)).size
		log(`运行时 tar.zst：${entries} 个条目，${Math.round(size / 1024 / 1024)} MB`)
	} finally {
		rmSync(stage, { recursive: true, force: true })
	}
}

/** 遍历运行树，返回相对路径与条目类型（f 文件 / d 目录 / l 链接）。 */
function walkTreeEntries(root) {
	const output = []
	const walk = (dir, rel) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const absolute = join(dir, entry.name)
			const relativePath = rel ? `${rel}/${entry.name}` : entry.name
			if (entry.isSymbolicLink()) {
				output.push({ path: relativePath, kind: 'l' })
			} else if (entry.isDirectory()) {
				output.push({ path: relativePath, kind: 'd' })
				walk(absolute, relativePath)
			} else if (entry.isFile()) {
				output.push({ path: relativePath, kind: 'f' })
			}
		}
	}
	walk(root, '')
	return output
}

/** 打包后核对归档与运行树：名称集合和条目类型数量都必须一致，防止漏打/多打。 */
export function verifyPackedArchive({ runtimeRoot, tarPath }) {
	const env = { ...process.env, LC_ALL: 'C' }
	const listed = spawnSync('tar', ['-tf', tarPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env })
	if (listed.status !== 0) fail(`读取 tar 失败：${listed.stderr ?? ''}`)
	const archived = new Set(
		listed.stdout
			.split('\n')
			.filter((line) => line && line !== '.' && line !== './')
			.map((line) => line.replace(/^\.\//, '').replace(/\/$/, '')),
	)
	// integrity.json 单独作为 APK 资产，不进归档（安装器也不需要它）。
	const tree = walkTreeEntries(runtimeRoot).filter((entry) => entry.path !== 'integrity.json')
	const expected = new Set(tree.map((entry) => entry.path))
	const problems = []
	const missing = [...expected].filter((path) => !archived.has(path))
	const extra = [...archived].filter((path) => !expected.has(path))
	if (missing.length > 0) problems.push(`归档缺 ${missing.length} 个条目：${missing.slice(0, 5).join('、')}`)
	if (extra.length > 0) problems.push(`归档多 ${extra.length} 个条目：${extra.slice(0, 5).join('、')}`)
	const detailed = spawnSync('tar', ['-tvf', tarPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env })
	if (detailed.status !== 0) {
		problems.push(`读取 tar 详情失败：${detailed.stderr ?? ''}`)
	} else {
		const counts = { '-': 0, d: 0, l: 0 }
		for (const line of detailed.stdout.split('\n')) {
			// tar 的 "./" 根条目不属于运行树内容，跳过。
			if (!line || line.endsWith(' ./')) continue
			if (line[0] in counts) counts[line[0]] += 1
		}
		const expectedCounts = { '-': 0, d: 0, l: 0 }
		for (const entry of tree) expectedCounts[entry.kind === 'f' ? '-' : entry.kind] += 1
		for (const [kind, label] of [['-', '文件'], ['d', '目录'], ['l', '链接']]) {
			if (counts[kind] !== expectedCounts[kind]) {
				problems.push(`归档${label}数 ${counts[kind]} 与运行树 ${expectedCounts[kind]} 不一致`)
			}
		}
	}
	if (problems.length > 0) fail(['运行时归档与运行树不一致：', ...problems.map((p) => `  - ${p}`)].join('\n'))
	return tree.length
}

function arg(argv, name, fallback) {
	const index = argv.indexOf(name)
	if (index < 0) return fallback
	const value = argv[index + 1]
	if (!value || value.startsWith('--')) fail(`${name} 需要一个值`)
	return value
}

function main() {
	const argv = process.argv.slice(2)
	const runtimeRoot = resolve(arg(argv, '--runtime') ?? fail('缺少 --runtime <assets/runtime 目录>'))
	const webDir = resolve(arg(argv, '--web') ?? fail('缺少 --web <webapp 构建产物目录>'))
	const assetsDir = resolve(arg(argv, '--assets-dir', process.env.BEECODEAI_ANDROID_RUNTIME_DIR ?? DEFAULT_ASSETS_DIR))
	const buildId = arg(argv, '--build-id', process.env.BEECODEAI_BUILD_ID)
	const deployment = arg(argv, '--deployment', process.env.BEECODEAI_APP_ENV || 'prod')
	assemble({ runtimeRoot, webDir, assetsDir, buildId, deployment })
	packRuntimeAssets(runtimeRoot)
	log('完成')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main()
	} catch (error) {
		if (error instanceof RuntimeBuildError) {
			console.error(error.message)
			process.exit(1)
		}
		throw error
	}
}