// Rust 编译缓存的共享位置与失效保护。
//
// Windows 桌面（容器内交叉编译）与 Linux/macOS 宿主二进制共用宿主机的 cargo target 目录，
// 这样换任务工作区也能复用编译产物。代价是 cargo 只按源文件 mtime 判断要不要重编：
// 新工作区里源码的 mtime 可能早于缓存里上一次构建的产物，cargo 会误判成 Fresh，
// 直接沿用别的构建的产物——本地 path 依赖 beecodeai-desktop-protocol 不消费 buildId，
// 中招时连 buildId 校验都发现不了（实测可复现）。
//
// 所以每次构建前把源码 mtime 刷成当前时间，让 cargo 重新校验这些 crate（第三方 crate 不受影响）。
// 清理方式见 docs/release-build.md「构建缓存」。
import { readdirSync, statSync, utimesSync } from 'node:fs'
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
