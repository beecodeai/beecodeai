/**
 * 运行时内命令与数据的安装：Pi 归档裁剪、browser/screen/vision 命令、ccusage、tzdata。
 *
 * 只负责把仓库源码与离线资产放进运行树；校验见 build-verify.mjs。
 */

import { tmpdir } from 'node:os'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { BEANSHELL_SOURCE_DIR, BROWSER_SOURCE_DIR, REPO_ROOT, SCREEN_SOURCE_DIR, VISION_SOURCE_DIR, fail, log, run } from './build-common.mjs'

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
export function installBrowser({ runtimeRoot }) {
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

/** 安装 beanshell 命令：Node 脚本放 usr/lib/beanshell，入口放 usr/bin。 */
export function installBeanshell({ runtimeRoot, sourceDir = BEANSHELL_SOURCE_DIR }) {
	if (!existsSync(sourceDir)) fail(`beanshell 命令源码目录不存在：${relative(REPO_ROOT, sourceDir)}`)
	const modules = readdirSync(sourceDir).filter((entry) => entry.endsWith('.mjs'))
	if (modules.length === 0) fail(`beanshell 命令没有 .mjs 模块：${sourceDir}`)
	const libDir = join(runtimeRoot, 'usr/lib/beanshell')
	mkdirSync(libDir, { recursive: true })
	for (const entry of modules) cpSync(join(sourceDir, entry), join(libDir, entry))
	const source = join(sourceDir, 'beanshell')
	if (!existsSync(source)) fail(`beanshell 命令缺少入口脚本：${relative(REPO_ROOT, source)}`)
	const binDir = join(runtimeRoot, 'usr/bin')
	mkdirSync(binDir, { recursive: true })
	const launcher = join(binDir, 'beanshell')
	cpSync(source, launcher)
	chmodSync(launcher, 0o755)
	log(`beanshell: 安装命令（${modules.length} 个模块）`)
}

/** 安装 vision 命令：Python 模块与入口脚本，来自本仓库源码。 */
export function installVisionCommands({ runtimeRoot }) {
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
	log(`vision: 代码 ${readdirSync(libDir).length} 个文件`)
}

/**
 * 安装 vision 模型与模型许可文本，来自下载资产。
 *
 * 和命令分开装：模型属于第三方资产（进基线帧），代码属于本仓库产物（进产物段）。
 */
export function installVisionModels({ runtimeRoot, visionModels }) {
	const modelsDir = join(runtimeRoot, 'usr/share/vision/models')
	mkdirSync(modelsDir, { recursive: true })
	for (const model of visionModels) {
		cpSync(model.path, join(modelsDir, model.file))
	}
	const licenseDir = join(runtimeRoot, 'usr/share/licenses/ppocr')
	mkdirSync(licenseDir, { recursive: true })
	cpSync(join(VISION_SOURCE_DIR, 'LICENSE'), join(licenseDir, 'LICENSE'))
	log(`vision: 模型 ${visionModels.length} 个`)
}

/** 解出 ccusage 静态二进制与 LICENSE；归档来自 npm 的 @ccusage/ccusage-linux-arm64。 */
export function installCcusage({ runtimeRoot, archivePath }) {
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
 * 并在 App 运行时环境里设 TZDIR（见 RuntimeEnvironment.build）。
 */
export function installTimezone({ runtimeRoot, debPath }) {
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
