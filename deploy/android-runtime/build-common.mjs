/**
 * 构建脚本的公共底座：错误类型、日志、子进程执行、路径常量、目录遍历。
 *
 * 路径全部由本目录推导，所以 build-*.mjs 必须与 build.mjs 放在同一目录；
 * 换目录会让 native/、vision/、screen/ 等相对路径失真。
 */

import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export class RuntimeBuildError extends Error {}

const HERE = dirname(fileURLToPath(import.meta.url))

export const VISION_SOURCE_DIR = join(HERE, 'vision')

export const BROWSER_SOURCE_DIR = join(HERE, 'browser')

/** 虚拟屏幕 CLI（Node）与虚拟屏幕服务（Java，编成 screen-service.jar）。 */
export const SCREEN_SOURCE_DIR = join(HERE, 'screen')

/** BeanShell CLI（Node）；Android 侧引擎在 webapp/android/app/src/server。 */
export const BEANSHELL_SOURCE_DIR = join(HERE, 'beanshell')

/** 元素树：DisplayDump 的 Java 源码与只用于编译期的 uiautomator stub。 */
export const VTREE_SOURCE_DIR = join(HERE, 'vision/vtree')

/** 兼容层源码（产物在本地资产目录 prebuilt/<标签>/，构建不需要 NDK：重建用 native/build-termux-exec.mjs）。 */
export const NATIVE_SOURCE_DIR = join(HERE, 'native')

export const REPO_ROOT = resolve(HERE, '../..')

/** App 侧 jar 产物目录：被 webapp/android/.gitignore 忽略，每次构建重新生成，不入库。 */
export const APP_ANDROID_ASSETS_DIR = join(REPO_ROOT, 'webapp/android/app/src/server/assets/android')

/** Termux 包里的链接大量写成这个假前缀；装进 App 私有目录后要改成相对路径。 */
export const TERMUX_PREFIX = '/data/data/com.termux/files/usr/'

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
export const CACHE_LAYOUT_VERSION = 'v2'

export function fail(message) {
	throw new RuntimeBuildError(message)
}

export function log(message) {
	console.log(`[android-runtime] ${message}`)
}

export function run(command, args, options = {}) {
	const result = spawnSync(command, args, { stdio: 'inherit', ...options })
	if (result.error) throw result.error
	if (result.status !== 0) fail(`命令失败（${result.status}）：${command} ${args.join(' ')}`)
}

export function runCapture(command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: 'utf8', ...options })
	if (result.error) throw result.error
	if (result.status !== 0) {
		fail(`命令失败（${result.status}）：${command} ${args.join(' ')}\n${result.stderr || result.stdout}`)
	}
	return result.stdout
}

export function listFiles(dir, rel = '') {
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
