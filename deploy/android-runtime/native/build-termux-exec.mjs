#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 重建兼容层产物：补丁版 libtermux-exec-direct-ld-preload.so 与 linux-run。
 *
 * APK 构建不依赖 NDK：产物随仓库提交在 native/prebuilt/，由本脚本在升级 termux-exec
 * 或修改 bee-exec-foreign.c 后重新生成。用法见 README「兼容层维护」。
 *
 * 需要：
 *   - termux-exec 2.5.0 源码（--source，解开 v2.5.0 tag 的 tarball）
 *   - termux-core 的 include/ 与 lib/（--termux-core，从 packages.lock.json 的 termux-core deb 解包）
 *   - NDK（--ndk 或 ANDROID_NDK_HOME），用 aarch64-linux-android26 目标
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const PATCH = join(HERE, 'termux-exec-bee.patch')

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
const out = resolve(arg('--out', join(HERE, 'prebuilt')))
const toolchain = join(ndk, 'toolchains/llvm/prebuilt/linux-x86_64/bin')
const clang = join(toolchain, 'clang')
const ar = join(toolchain, 'llvm-ar')
const strip = join(toolchain, 'llvm-strip')

if (!existsSync(join(source, 'lib/termux-exec_nos_c/tre/src'))) fail('--source 不是 termux-exec 源码根：' + source)
if (!existsSync(join(termuxCore, 'lib/libtermux-core_nos_c_tre.a'))) fail('--termux-core 缺少 lib/libtermux-core_nos_c_tre.a')

const work = join(out, '.build')
rmSync(work, { recursive: true, force: true })
mkdirSync(join(work, 'obj'), { recursive: true })
mkdirSync(out, { recursive: true })

// 补丁是相对 termux-exec 源码根的，已经打过就跳过（幂等）。
const check = spawnSync('patch', ['-p1', '--dry-run', '-i', PATCH], { cwd: source, encoding: 'utf8' })
if (check.status === 0) run('patch', ['-p1', '-i', PATCH], { cwd: source })

const defines = [
	'-DTERMUX_EXEC_PKG__VERSION="2.5.0"',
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
chmodSync(join(out, 'linux-run'), 0o755)
chmodSync(join(out, 'libtermux-exec-direct-ld-preload.so'), 0o755)
rmSync(work, { recursive: true, force: true })

// --update-lock：把新产物的 size/sha256 写回 packages.lock.json 的 prebuilt 段。
// 只改 prebuilt，其余段（deb、bootstrap、sysroot…）原样保留，避免手抄哈希抄错。
if (process.argv.includes('--update-lock')) {
	const lockPath = join(HERE, '../../../deploy/android-runtime/packages.lock.json')
	const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
	const files = ['libtermux-exec-direct-ld-preload.so', 'linux-run'].map((file) => {
		const path = join(out, file)
		return { file, size: statSync(path).size, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }
	})
	lock.prebuilt = { ...(lock.prebuilt ?? {}), files }
	writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n')
	console.log('已更新 lock 的 prebuilt 段：' + lockPath)
}
console.log('完成：' + out)