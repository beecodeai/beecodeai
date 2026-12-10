#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_ASSETS_DIR } from '../build-common.mjs'
import { PREBUILT_NAMES, allocatePrebuiltLabel, readLock, writeLock } from '../build-lock.mjs'

/**
 * 重建兼容层产物：补丁版 libtermux-exec-direct-ld-preload.so 与 linux-run。
 *
 * APK 构建不依赖 NDK：产物放在本地资产目录的 prebuilt/<构建标签>/ 里（随清单校验，合并后上传云盘），
 * 由本脚本在升级 termux-exec 或修改 bee-exec-foreign.c 后重新生成。用法见 README「兼容层维护」。
 *
 * 构建标签 = termux-exec-<上游版本>-<上游提交>-termux-core-<上游版本>-<上游提交>-<日期>[-序号]：
 * 文件名保持运行时名，标签只出现在目录上；
 * 同一天构建出不同内容自动取下一个序号，不会覆盖已有目录。
 *
 * 需要：
 *   - termux-exec 2.5.0 源码（--source，git clone v2.5.0）
 *   - termux-core-package 0.4.0 源码（--termux-core-src，git clone v0.4.0）：头文件与静态库都从源码编，
 *     deb 里只有 .so、没有静态库
 *   - NDK（--ndk 或 ANDROID_NDK_HOME），用 aarch64-linux-android26 目标
 *
 * 两个源码目录必须是 git 仓库：产物的出处（上游 commit）是从 HEAD 读出来的，不靠手抄。
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const PATCH = join(HERE, 'termux-exec-bee.patch')
const LOCK_PATH = join(HERE, '../../../deploy/android-runtime/packages.lock.json')

/** 上游 termux-exec 版本：同时用于编译宏与云盘构建标签。 */
const TERMUX_EXEC_VERSION = '2.5.0'
/** 上游 termux-core-package 版本：静态库的源码版本。 */
const TERMUX_CORE_VERSION = '0.4.0'

/** termux-core 的常量宏：照上游 termux-core-package Makefile 的 TERMUX__CONSTANTS__MACRO_FLAGS。 */
const termuxCoreDefines = [
	'-DTERMUX_CORE_PKG__VERSION="' + TERMUX_CORE_VERSION + '"',
	'-DTERMUX__NAME="Termux"',
	'-DTERMUX__LNAME="termux"',
	'-DTERMUX__REPOS_HOST_ORG_NAME="termux"',
	'-DTERMUX_APP__DATA_DIR="/data/data/com.termux"',
	'-DTERMUX__ROOTFS="/data/data/com.termux/files"',
	'-DTERMUX__PREFIX="/data/data/com.termux/files/usr"',
	'-DTERMUX__PREFIX__BIN_DIR="/data/data/com.termux/files/usr/bin"',
	'-DTERMUX__PREFIX__TMP_DIR="/data/data/com.termux/files/usr/tmp"',
	'-DTERMUX_ENV__S_TERMUX="TERMUX__"',
	'-DTERMUX_ENV__S_TERMUX_APP="TERMUX_APP__"',
	'-DTERMUX_ENV__S_TERMUX_ROOTFS="TERMUX_ROOTFS__"',
	'-DTERMUX_ENV__S_TERMUX_CORE__TESTS="TERMUX_CORE__TESTS__"',
]

/** libtermux-core_nos_c_tre.a 的源文件：照上游 Makefile 的 LIBTERMUX_CORE__NOS__C__SOURCE_FILES（顺序也照抄）。 */
const termuxCoreSources = [
	'lib/termux-core_nos_c/tre/src/android/shell/command/environment/AndroidShellEnvironment.c',
	'lib/termux-core_nos_c/tre/src/TermuxCoreLibraryConfig.c',
	'lib/termux-core_nos_c/tre/src/data/AssertUtils.c',
	'lib/termux-core_nos_c/tre/src/data/DataUtils.c',
	'lib/termux-core_nos_c/tre/src/logger/FileLoggerImpl.c',
	'lib/termux-core_nos_c/tre/src/logger/Logger.c',
	'lib/termux-core_nos_c/tre/src/logger/StandardLoggerImpl.c',
	'lib/termux-core_nos_c/tre/src/security/SecurityUtils.c',
	'lib/termux-core_nos_c/tre/src/termux/file/TermuxFile.c',
	'lib/termux-core_nos_c/tre/src/termux/shell/command/environment/TermuxShellEnvironment.c',
	'lib/termux-core_nos_c/tre/src/termux/shell/command/environment/termux_core/TermuxCoreShellEnvironment.c',
	'lib/termux-core_nos_c/tre/src/unix/file/UnixFileUtils.c',
	'lib/termux-core_nos_c/tre/src/unix/os/process/UnixForkUtils.c',
	'lib/termux-core_nos_c/tre/src/unix/os/process/UnixSafeStrerror.c',
	'lib/termux-core_nos_c/tre/src/unix/os/process/UnixSignalUtils.c',
	'lib/termux-core_nos_c/tre/src/unix/os/selinux/UnixSeLinuxUtils.c',
	'lib/termux-core_nos_c/tre/src/unix/shell/command/environment/UnixShellEnvironment.c',
]

function today() {
	const now = new Date()
	return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
}

function fail(message) {
	console.error(message)
	process.exit(1)
}

function arg(name, fallback) {
	const index = process.argv.indexOf(name)
	if (index < 0) return fallback
	const value = process.argv[index + 1]
	if (!value) fail(name + ' 需要一个值')
	return value
}

/**
 * 读 git 仓库的 HEAD 提交。产物的出处只能来自真实提交，读不到就失败，不写一个猜的值。
 */
function gitCommit(dir, label) {
	const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
	const sha = head.status === 0 ? head.stdout.trim() : ''
	if (!/^[0-9a-f]{40}$/.test(sha)) fail(label + ' 不是 git 仓库（读不到 commit）：' + dir + '，用 README 里的 git clone 取源码')
	return sha
}

function findNdk() {
	const explicit = arg('--ndk', process.env.ANDROID_NDK_HOME)
	if (explicit) return explicit
	const root = join(homedir(), 'opt/android-sdk/ndk')
	if (!existsSync(root)) fail('找不到 NDK：传 --ndk 或设 ANDROID_NDK_HOME')
	const versions = readdirSync(root).sort()
	if (versions.length === 0) fail('NDK 目录为空：' + root)
	return join(root, versions[versions.length - 1])
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { stdio: 'inherit', ...options })
	if (result.error) throw result.error
	if (result.status !== 0) fail('命令失败（' + result.status + '）：' + command + ' ' + args.join(' '))
}

const source = resolve(arg('--source') || fail('缺少 --source <termux-exec 源码目录>'))
const termuxCoreSrc = resolve(arg('--termux-core-src') || fail('缺少 --termux-core-src <termux-core-package 源码目录>'))
const termuxCoreInclude = join(termuxCoreSrc, 'lib/termux-core_nos_c/tre/include')
const ndk = findNdk()
// 先构建到临时目录：产物要按构建标签放进资产目录，不写进仓库。
const out = mkdtempSync(join(tmpdir(), 'bee-prebuilt-build-'))
const toolchain = join(ndk, 'toolchains/llvm/prebuilt/linux-x86_64/bin')
const clang = join(toolchain, 'clang')
const ar = join(toolchain, 'llvm-ar')
const strip = join(toolchain, 'llvm-strip')

if (!existsSync(join(source, 'lib/termux-exec_nos_c/tre/src'))) fail('--source 不是 termux-exec 源码根：' + source)
if (!existsSync(join(termuxCoreSrc, termuxCoreSources[0]))) fail('--termux-core-src 不是 termux-core-package 源码根：' + termuxCoreSrc)

// 出处：两个上游源码的 HEAD + NDK 版本，编成一个字符串链进两件产物，strings 就能看出来。
//
// 这里不写本仓库的提交号：产物字节就不该随与本文件无关的提交变化，否则同一个上游源码
// 换个提交重建就换一套哈希，清单跟着抖。本仓库代码有没有未提交改动用 native/dirty 标出来。
const execCommit = gitCommit(source, '--source')
const coreCommit = gitCommit(termuxCoreSrc, '--termux-core-src')
// 只看真正编进产物的代码（native/ 下的 C、补丁、本脚本）有没有未提交改动；清单、文档、忽略文件都不算。
const beeDirty = spawnSync('git', ['-C', HERE, 'status', '--porcelain', '--untracked-files=no', '--', '.'], { encoding: 'utf8' }).stdout.trim() !== ''
const buildInfo =
	'bee-build: termux-exec ' + TERMUX_EXEC_VERSION + '@' + execCommit.slice(0, 7) +
	' termux-core ' + TERMUX_CORE_VERSION + '@' + coreCommit.slice(0, 7) +
	' ndk ' + basename(ndk) +
	(beeDirty ? ' native/dirty' : '')

const work = join(out, '.build')
rmSync(work, { recursive: true, force: true })
mkdirSync(join(work, 'obj'), { recursive: true })

// termux-core 的静态库 deb 里没有：照上游 Makefile 的源文件与常量宏自己编。
// 选项与 termux-exec 这边一致（-O2、不加 FORTIFY / stack-protector），换掉会改变产物。
const termuxCoreArchive = join(work, 'libtermux-core_nos_c_tre.a')
const termuxCoreObjects = termuxCoreSources.map((file, index) => {
	const object = join(work, 'obj/tc' + index + '.o')
	run(clang, ['--target=aarch64-linux-android26', '-c', '-O2', '-fPIC', '-fvisibility=default', '-I', termuxCoreInclude, ...termuxCoreDefines, '-o', object, join(termuxCoreSrc, file)])
	return object
})
run(ar, ['rcs', termuxCoreArchive, ...termuxCoreObjects])

// 出处串：内部链接 + used，既不新增导出符号，也不会被 strip 掉。
const infoSource = join(work, 'bee-build-info.c')
writeFileSync(infoSource, 'static const char BEE_BUILD_INFO[] __attribute__((used)) = "' + buildInfo + '";\n')
const infoObject = join(work, 'obj/bee-build-info.o')
run(clang, ['--target=aarch64-linux-android26', '-c', '-O2', '-fPIC', '-fvisibility=default', '-o', infoObject, infoSource])

// 补丁是相对 termux-exec 源码根的，已经打过就跳过（幂等）。
const check = spawnSync('patch', ['-p1', '--dry-run', '-i', PATCH], { cwd: source, encoding: 'utf8' })
if (check.status === 0) run('patch', ['-p1', '-i', PATCH], { cwd: source })

const defines = [
	'-DTERMUX_EXEC_PKG__VERSION="' + TERMUX_EXEC_VERSION + '"',
	'-DTERMUX__NAME="Termux"',
	'-DTERMUX__LNAME="termux"',
	'-DTERMUX__REPOS_HOST_ORG_NAME="termux"',
	'-DTERMUX_APP__DATA_DIR="/data/data/com.termux"',
	'-DTERMUX__ROOTFS="/data/data/com.termux/files"',
	'-DTERMUX__PREFIX="/data/data/com.termux/files/usr"',
	'-DTERMUX__PREFIX__BIN_DIR="/data/data/com.termux/files/usr/bin"',
	'-DTERMUX_ENV__S_TERMUX="TERMUX__"',
	'-DTERMUX_ENV__S_TERMUX_APP="TERMUX_APP__"',
	'-DTERMUX_ENV__S_TERMUX_ROOTFS="TERMUX_ROOTFS__"',
	'-DTERMUX_ENV__S_TERMUX_EXEC="TERMUX_EXEC__"',
	'-DTERMUX_ENV__S_TERMUX_EXEC__TESTS="TERMUX_EXEC__TESTS__"',
	'-DLIBTERMUX_EXEC__NOS__C__EXECVE_CALL__CHECK_ARGV0_BUFFER_OVERFLOW=0',
]
const common = [
	'--target=aarch64-linux-android26',
	'-O2',
	'-fPIC',
	'-I', join(source, 'lib/termux-exec_nos_c/tre/include'),
	'-I', termuxCoreInclude,
	'-I', HERE,
	...defines,
]

// Android 15 的 16 KB 页设备要求所有随包 .so 按 0x4000 对齐。
const pageAlign = ['-Wl,-z,max-page-size=16384']

const sources = [
	'lib/termux-exec_nos_c/tre/src/TermuxExecLibraryConfig.c',
	'lib/termux-exec_nos_c/tre/src/termux/api/termux_exec/service/ld_preload/TermuxExecLDPreload.c',
	'lib/termux-exec_nos_c/tre/src/termux/api/termux_exec/service/ld_preload/direct/exec/ExecIntercept.c',
	'lib/termux-exec_nos_c/tre/src/termux/api/termux_exec/service/ld_preload/direct/exec/ExecVariantsIntercept.c',
	'lib/termux-exec_nos_c/tre/src/termux/os/process/termux_exec/TermuxExecProcess.c',
	'lib/termux-exec_nos_c/tre/src/termux/shell/command/environment/termux_exec/TermuxExecShellEnvironment.c',
]
const objects = []
sources.forEach((file, index) => {
	const object = join(work, 'obj/t' + index + '.o')
	run(clang, ['-c', ...common, '-fvisibility=default', '-o', object, join(source, file)])
	objects.push(object)
})
const bee = join(work, 'obj/bee.o')
run(clang, ['-c', ...common, '-fvisibility=hidden', '-o', bee, join(HERE, 'bee-exec-foreign.c')])
// 前缀重定向要导出 libc 符号（open/stat/...）供动态链接器拦截，不能用 hidden。
const beePrefix = join(work, 'obj/bee-prefix.o')
run(clang, ['-c', ...common, '-fvisibility=default', '-o', beePrefix, join(HERE, 'bee-prefix.c')])

const archive = join(work, 'libtermux-exec_nos_c_tre.a')
run(ar, ['rcs', archive, ...objects])

run(clang, [
	...common,
	...pageAlign,
	'-shared',
	'-fvisibility=hidden',
	'-o', join(out, 'libtermux-exec-direct-ld-preload.so'),
	join(source, 'app/termux-exec-direct-ld-preload/src/termux/api/termux_exec/service/ld_preload/direct/TermuxExecDirectLDPreloadEntryPoint.c'),
	bee,
	beePrefix,
	infoObject,
	'-Wl,--exclude-libs=ALL',
	archive,
	termuxCoreArchive,
])
run(clang, ['--target=aarch64-linux-android26', '-O2', '-I', HERE, ...pageAlign, '-o', join(out, 'linux-run'), join(HERE, 'linux-run.c'), bee, beePrefix, infoObject])
run(strip, ['--strip-unneeded', join(out, 'libtermux-exec-direct-ld-preload.so'), join(out, 'linux-run')])
rmSync(work, { recursive: true, force: true })
chmodSync(join(out, 'linux-run'), 0o755)
chmodSync(join(out, 'libtermux-exec-direct-ld-preload.so'), 0o755)

// 产物按构建标签放进本地资产目录：prebuilt/termux-exec-<版本>-<上游提交>-termux-core-<版本>-<上游提交>-<日期>[-序号]/，
// 文件名保持运行时名。
const assetsDir = resolve(arg('--assets-dir', DEFAULT_ASSETS_DIR))
const files = PREBUILT_NAMES.map((name) => ({ name, data: readFileSync(join(out, name)) }))
const explicitOut = arg('--out')
let target
let label = null
if (explicitOut) {
	target = resolve(explicitOut)
	mkdirSync(target, { recursive: true })
} else {
	const version = 'termux-exec-' + TERMUX_EXEC_VERSION + '-' + execCommit.slice(0, 7) +
		'-termux-core-' + TERMUX_CORE_VERSION + '-' + coreCommit.slice(0, 7)
	const allocated = allocatePrebuiltLabel({ assetsDir, version, date: today(), files })
	label = allocated.label
	target = allocated.dir
	mkdirSync(target, { recursive: true })
}
for (const file of files) {
	const destination = join(target, file.name)
	cpSync(join(out, file.name), destination)
	chmodSync(destination, 0o755)
}
rmSync(out, { recursive: true, force: true })
console.log('产物目录：' + target)
console.log(buildInfo)

// --update-lock：把清单里的 prebuilt 两条替换成本次产物（清单里恒为 2 条、指向一个标签）。
if (process.argv.includes('--update-lock')) {
	if (!label) fail('--update-lock 只能配合构建标签使用：去掉 --out，产物会进资产目录 prebuilt/<标签>/')
	const lock = readLock()
	const entries = lock.files.filter((entry) => !entry.path.startsWith('prebuilt/'))
	for (const file of files) {
		entries.push({
			path: 'prebuilt/' + label + '/' + file.name,
			size: statSync(join(target, file.name)).size,
			sha256: createHash('sha256').update(file.data).digest('hex'),
		})
	}
	writeLock(LOCK_PATH, entries)
	console.log('已更新清单的 prebuilt 两条：' + label)
}
