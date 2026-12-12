// Rust 编译缓存的共享位置、互斥锁与失效保护。
//
// Windows 桌面（容器内交叉编译）与 Linux/macOS 宿主二进制共用宿主机的 cargo target 目录，
// 这样换任务工作区也能复用编译产物。代价是 cargo 只按源文件 mtime 判断要不要重编：
// 新工作区里源码的 mtime 可能早于缓存里上一次构建的产物，cargo 会误判成 Fresh，
// 直接沿用别的构建的产物——本地 path 依赖 beecodeai-desktop-protocol 不消费 buildId，
// 中招时连 buildId 校验都发现不了（实测可复现）。
//
// 所以「刷新源码 mtime → 编译 → 复制产物」必须在同一把跨工作区的锁里完成：
// 只刷新不锁，两个构建会先后刷新、后拿锁的那个仍可能把源码判成 Fresh。
// 清理方式见 docs/release-build.md「构建缓存」。
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, statSync, utimesSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 构建缓存根目录；同一台机器上的工作区共用。 */
export const BUILD_CACHE_ROOT = join(homedir(), '.cache/beecodeai')

/** Windows 桌面交叉编译的缓存目录（cargo registry / MSVC CRT / target）。 */
export function windowsCaches(root = BUILD_CACHE_ROOT) {
	const base = join(root, 'desktop-windows')
	return {
		base,
		registry: join(base, 'cargo-registry'),
		xwin: join(base, 'cargo-xwin'),
		target: join(base, 'cargo-target'),
	}
}

/** Linux/macOS 宿主二进制（4 个）共用的编译目录。 */
export function hostTargetDir(root = BUILD_CACHE_ROOT) {
	return join(root, 'desktop-hosts', 'target')
}

/**
 * 桌面端 Rust 编译的源码输入（相对仓库根）。
 * webapp/dist 每次构建都重新生成、mtime 天然是新的，不在这里。
 */
export const DESKTOP_RUST_SOURCES = Object.freeze([
	'daemon/desktop/src-tauri/src',
	'daemon/desktop/src-tauri/build.rs',
	'daemon/desktop/src-tauri/Cargo.toml',
	'daemon/desktop/src-tauri/Cargo.lock',
	'daemon/desktop/src-tauri/tauri.conf.json',
	'daemon/desktop/src-tauri/capabilities',
	'daemon/desktop/src-tauri/icons',
	'daemon/desktop/src-tauri/windows',
	'daemon/desktop/protocol/src',
	'daemon/desktop/protocol/Cargo.toml',
])

function collectFiles(path, files) {
	let stats
	try {
		stats = statSync(path)
	} catch {
		// 路径不存在就跳过：个别输入（如 windows/）只在特定构建模式下用到。
		return
	}
	if (stats.isDirectory()) {
		for (const entry of readdirSync(path)) collectFiles(join(path, entry), files)
		return
	}
	if (stats.isFile()) files.push(path)
}

/**
 * 把桌面端 Rust 源码的 mtime 刷到 now，返回刷新的文件数（构建日志用）。
 * repoRoot 可注入，便于单测。
 */
export function refreshCargoSourceMtimes(repoRoot, now = new Date()) {
	const files = []
	for (const relative of DESKTOP_RUST_SOURCES) {
		collectFiles(join(repoRoot, relative), files)
	}
	for (const file of files) utimesSync(file, now, now)
	return files.length
}

// flock 锁随打开的文件描述一同传递：Python 只负责调用系统锁，Node 与编译子进程持有同一描述符。
// 最后一个描述符关闭时内核释放锁，不按时间猜测构建是否还活着，也不删锁文件（避免锁住不同的 inode）。
const FLOCK = `
import fcntl, sys
try:
    fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    print('[build-cache] 等待共享编译目录：' + sys.argv[1], flush=True)
    fcntl.flock(3, fcntl.LOCK_EX)
`

/** 锁住共享 target，直到本次构建把产物复制到自己的目录。 */
export function acquireBuildLock(lockPath) {
	const fd = openSync(lockPath, 'a')
	try {
		const result = spawnSync('python3', ['-c', FLOCK, lockPath], {
			stdio: ['ignore', 'inherit', 'inherit', fd],
		})
		if (result.error) throw result.error
		if (result.status !== 0) throw new Error(`无法锁定共享编译目录：${lockPath}`)
		return { fd, release: () => closeSync(fd) }
	} catch (error) {
		closeSync(fd)
		throw error
	}
}
/** 已在锁内的标记：持有锁的父进程通过它告诉重入的构建脚本「不要再抢锁」。 */
export const BUILD_LOCK_HELD_ENV = 'BEECODEAI_BUILD_LOCK_HELD'

/**
 * 在共享编译目录的锁内执行一条子命令：刷新源码 mtime → 跑子命令 → 释放锁。
 *
 * 其它模块（daemon/desktop 的 Windows 交叉编译）通过这个 CLI 复用锁与 mtime 逻辑，
 * 不再跨模块 import：锁仍然横跨「刷新 + 编译 + 复制产物」，与进程内调用等价。
 */
export function runLocked({ lockPath, repoRoot, command, args, cwd = process.cwd(), env = process.env }) {
	const lock = acquireBuildLock(lockPath)
	try {
		if (repoRoot) refreshCargoSourceMtimes(repoRoot)
		const child = spawn(command, args, {
			cwd,
			env: { ...env, [BUILD_LOCK_HELD_ENV]: '1' },
			stdio: 'inherit',
			shell: false,
		})
		const forward = (signal) => () => child.kill(signal)
		const onInt = forward('SIGINT')
		const onTerm = forward('SIGTERM')
		process.once('SIGINT', onInt)
		process.once('SIGTERM', onTerm)
		child.once('exit', () => {
			process.off('SIGINT', onInt)
			process.off('SIGTERM', onTerm)
		})
		return new Promise((resolveExit, rejectExit) => {
			child.once('error', rejectExit)
			child.once('close', (code, signal) => {
				if (signal) rejectExit(new Error('锁内子命令被信号中断：' + signal))
				else resolveExit(code ?? 1)
			})
		})
	} finally {
		lock.release()
	}
}

export function main(argv) {
	const separator = argv.indexOf('--')
	const head = separator >= 0 ? argv.slice(0, separator) : argv
	const tail = separator >= 0 ? argv.slice(separator + 1) : []
	const flag = (name) => {
		const index = head.indexOf(name)
		return index >= 0 ? head[index + 1] : undefined
	}
	if (head.includes('--paths')) {
		const caches = windowsCaches()
		console.log(
			JSON.stringify({
				base: caches.base,
				registry: caches.registry,
				xwin: caches.xwin,
				target: caches.target,
				buildLock: join(caches.base, '.build.flock'),
				hostTarget: hostTargetDir(),
			}),
		)
		return Promise.resolve(0)
	}
	if (head.includes('--refresh-mtimes')) {
		const repoRoot = flag('--refresh-mtimes')
		if (!repoRoot) throw new Error('--refresh-mtimes 需要仓库根路径')
		console.log(String(refreshCargoSourceMtimes(resolve(repoRoot))))
		return Promise.resolve(0)
	}
	if (head.includes('run-locked')) {
		const lockPath = flag('--lock')
		if (!lockPath) throw new Error('run-locked 需要 --lock <path>')
		if (tail.length === 0) throw new Error('run-locked 需要 -- 之后的命令')
		return runLocked({
			lockPath,
			repoRoot: flag('--refresh-mtimes-root'),
			command: tail[0],
			args: tail.slice(1),
		})
	}
	console.error('usage: node deploy/cargo-cache.mjs --paths')
	console.error('       node deploy/cargo-cache.mjs --refresh-mtimes <repo>')
	console.error('       node deploy/cargo-cache.mjs run-locked --lock <path> [--refresh-mtimes-root <repo>] -- <cmd...>')
	return Promise.resolve(2)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code
		},
		(error) => {
			console.error(error instanceof Error ? error.message : String(error))
			process.exitCode = 1
		},
	)
}
