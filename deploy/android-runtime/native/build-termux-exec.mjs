#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_ASSETS_DIR } from '../build-common.mjs'
import { PREBUILT_NAMES, allocatePrebuiltLabel, readLock, writeLock } from '../build-lock.mjs'

/**
 * 重建兼容层产物：补丁版 libtermux-exec-direct-ld-preload.so 与 linux-run。
 *
 * APK 构建不依赖 NDK：产物放在本地资产目录的 prebuilt/<构建标签>/ 里（随清单校验，合并后上传云盘），
 * 由本脚本在升级 termux-exec 或修改 bee-exec-foreign.c 后重新生成。用法见 README「兼容层维护」。
 *
 * 构建标签 = termux-exec-<上游版本>-<日期>[-序号]：文件名保持运行时名，标签只出现在目录上；
 * 同一天构建出不同内容自动取下一个序号，不会覆盖已有目录。
 *
 * 需要：
 *   - termux-exec 2.5.0 源码（--source，解开 v2.5.0 tag 的 tarball）
 *   - termux-core 的 include/ 与 lib/（--termux-core，从 termux-core deb 解包后自行编静态库）
 *   - NDK（--ndk 或 ANDROID_NDK_HOME），用 aarch64-linux-android26 目标
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const PATCH = join(HERE, 'termux-exec-bee.patch')
const LOCK_PATH = join(HERE, '../../../deploy/android-runtime/packages.lock.json')

/** 上游 termux-exec 版本：同时用于编译宏与云盘构建标签。 */
const TERMUX_EXEC_VERSION = '2.5.0'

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
const termuxCore = resolve(arg('--termux-core') || fail('缺少 --termux-core <termux-core 前缀>'))
const ndk = findNdk()
// 先构建到临时目录：产物要按构建标签放进资产目录，不写进仓库。
const out = mkdtempSync(join(tmpdir(), 'bee-prebuilt-build-'))
const toolchain = join(ndk, 'toolchains/llvm/prebuilt/linux-x86_64/bin')
const clang = join(toolchain, 'clang')
const ar = join(toolchain, 'llvm-ar')
const strip = join(toolchain, 'llvm-strip')

if (!existsSync(join(source, 'lib/termux-exec_nos_c/tre/src'))) fail('--source 不是 termux-exec 源码根：' + source)
if (!existsSync(join(termuxCore, 'lib/libtermux-core_nos_c_tre.a'))) fail('--termux-core 缺少 lib/libtermux-core_nos_c_tre.a')

const work = join(out, '.build')
rmSync(work, { recursive: true, force: true })
mkdirSync(join(work, 'obj'), { recursive: true })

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
	'-I', join(termuxCore, 'include/termux-core'),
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
	'-Wl,--exclude-libs=ALL',
	archive,
	join(termuxCore, 'lib/libtermux-core_nos_c_tre.a'),
])
run(clang, ['--target=aarch64-linux-android26', '-O2', '-I', HERE, ...pageAlign, '-o', join(out, 'linux-run'), join(HERE, 'linux-run.c'), bee, beePrefix])
run(strip, ['--strip-unneeded', join(out, 'libtermux-exec-direct-ld-preload.so'), join(out, 'linux-run')])
rmSync(work, { recursive: true, force: true })
chmodSync(join(out, 'linux-run'), 0o755)
chmodSync(join(out, 'libtermux-exec-direct-ld-preload.so'), 0o755)

// 产物按构建标签放进本地资产目录：prebuilt/<termux-exec 版本>-<日期>[-序号]/，文件名保持运行时名。
const assetsDir = resolve(arg('--assets-dir', DEFAULT_ASSETS_DIR))
const files = PREBUILT_NAMES.map((name) => ({ name, data: readFileSync(join(out, name)) }))
const explicitOut = arg('--out')
let target
let label = null
if (explicitOut) {
	target = resolve(explicitOut)
	mkdirSync(target, { recursive: true })
} else {
	const allocated = allocatePrebuiltLabel({ assetsDir, version: 'termux-exec-' + TERMUX_EXEC_VERSION, date: today(), files })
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
