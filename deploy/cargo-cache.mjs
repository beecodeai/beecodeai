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
import { mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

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

/** 锁目录超过这个时长视为崩溃残留（正常构建远小于它）。 */
const LOCK_STALE_MS = 60 * 60 * 1000

/**
 * 共享编译目录的跨进程互斥锁（mkdir 是原子的，不依赖 flock，macOS 也能用）。
 *
 * 覆盖「刷新 mtime → 编译 → 复制产物」整段：少了任何一段，另一个工作区的构建都能
 * 在中间插进来，把别的版本的产物当成自己的（同 buildId 时连 buildId 校验都发现不了）。
 * 返回释放函数；进程崩溃留下的锁在 1 小时后失效。
 */
export function acquireBuildLock(lockDir, { label = 'build', staleMs = LOCK_STALE_MS } = {}) {
	let warned = false
	for (;;) {
		try {
			mkdirSync(lockDir)
			writeFileSync(
				join(lockDir, 'owner.json'),
				JSON.stringify({ pid: process.pid, label, startedAt: new Date().toISOString() }),
			)
			return () => rmSync(lockDir, { recursive: true, force: true })
		} catch (error) {
			if (error.code !== 'EEXIST') throw error
		}
		let ageMs = 0
		try {
			ageMs = Date.now() - statSync(lockDir).mtimeMs
		} catch {
			// 刚好被释放，直接重试。
			continue
		}
		if (ageMs > staleMs) {
			rmSync(lockDir, { recursive: true, force: true })
			continue
		}
		if (!warned) {
			console.log(`[build-cache] 另一个构建正在使用共享编译目录，等待锁：${lockDir}`)
			warned = true
		}
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
	}
}
