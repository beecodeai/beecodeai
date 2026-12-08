#!/usr/bin/env node
/**
 * 把 libbun 三件产物装进 Android runtime assets 树。
 *
 * 与 deploy/meilisearch-android/install.mjs 同一条路子：拷贝产物 + 登记 manifest.txt。
 * RuntimeInstaller 只安装 manifest 里登记过的条目，漏登记等于没打包。
 *
 * 为什么分发目录里放 libbun.so.zst 而不是 113 MB 的原始 .so：云盘是跨机器共用的，
 * 38 MB 的传输量是 113 MB 的三分之一；解压一次只需要几秒。装进 runtime 树后仍是原始
 * .so，再由 android-runtime/build.mjs 按 integrity 清单压成逐文件 .zst 进 APK。
 *
 * 用法：node deploy/libbun/install.mjs --runtime <assets/runtime> --artifact-dir <libbun/<版本>/<buildId>>
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 分发目录里允许出现的文件（MANIFEST.json 之外）。 */
export const ARTIFACTS = ['libbun.so.zst', 'bun', 'libbunhost.so']

/**
 * manifest.txt 条目。
 * - bun：可执行，替代 Termux bun；
 * - 两个 .so：不可执行，分别由 launcher dlopen 和 :daemon 进程 System.load；
 * - bunx 是指向 bun 的链接：Bun 用 argv[0] 结尾判断（is_bun_x），链接即等价，不需要第二个二进制。
 */
export const MANIFEST_ENTRIES = [
	{ path: 'usr/bin/bun', executable: true },
	{ path: 'usr/lib/libbun.so', executable: false },
	{ path: 'usr/lib/libbunhost.so', executable: false },
]

export const MANIFEST_LINKS = [{ path: 'usr/bin/bunx', target: 'bun' }]

export class InstallError extends Error {}

function fail(message) {
	throw new InstallError(message)
}

export function manifestLine(entry) {
	return `${entry.path}\t${entry.executable ? '1' : '0'}`
}

export function manifestLinkLine(link) {
	return `LINK:${link.path}\t${link.target}`
}

/** 幂等地补 manifest 条目：已有的不动，缺的追加；返回新文本与新增条目。 */
export function ensureManifestEntries(text, entries = MANIFEST_ENTRIES, links = MANIFEST_LINKS) {
	const lines = text.length === 0 ? [] : text.replace(/\n$/, '').split('\n')
	const existing = new Set(lines)
	const added = []
	for (const line of [...entries.map(manifestLine), ...links.map(manifestLinkLine)]) {
		if (existing.has(line)) continue
		lines.push(line)
		existing.add(line)
		added.push(line)
	}
	return { text: `${lines.join('\n')}\n`, added }
}

export function sha256(buffer) {
	return createHash('sha256').update(buffer).digest('hex')
}

export function parseArgs(argv) {
	const options = { runtime: undefined, artifactDir: undefined }
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index]
		if (arg === '--runtime' || arg === '--artifact-dir') {
			const value = argv[index + 1]
			if (!value || value.startsWith('--')) fail(`${arg} 需要一个值`)
			if (arg === '--runtime') options.runtime = resolve(value)
			else options.artifactDir = resolve(value)
			index += 1
			continue
		}
		fail(`未知参数：${arg}`)
	}
	if (!options.runtime) fail('缺少 --runtime <assets/runtime>')
	if (!options.artifactDir) fail('缺少 --artifact-dir <libbun/<版本>/<buildId>>')
	return options
}

/** 校验分发目录：清单自洽 + 每个文件的 size/sha256 与清单一致。 */
export function readManifest(artifactDir) {
	const manifestPath = join(artifactDir, 'MANIFEST.json')
	if (!existsSync(manifestPath)) fail(`找不到 ${manifestPath}（先跑 build.sh 并同步云盘）`)
	const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
	if (manifest.canary !== false) fail(`MANIFEST.json 的 canary 应为 false，实际 ${manifest.canary}`)
	const files = new Map((manifest.files ?? []).map((entry) => [entry.file, entry]))
	for (const file of ARTIFACTS) {
		const entry = files.get(file)
		if (!entry) fail(`MANIFEST.json 缺少 ${file}`)
		const path = join(artifactDir, file)
		if (!existsSync(path)) fail(`缺件：${path}`)
		const size = statSync(path).size
		if (size !== entry.size) fail(`${file} 大小不符：清单 ${entry.size} 实际 ${size}`)
		const digest = sha256(readFileSync(path))
		if (digest !== entry.sha256) fail(`${file} sha256 不符：清单 ${entry.sha256} 实际 ${digest}`)
	}
	return manifest
}

/** 解压 zstd 到目标路径；zstd 缺失时给出可执行的下一步，而不是静默跳过。 */
export function decompressZstd(source, target) {
	try {
		execFileSync('zstd', ['-dqf', source, '-o', target], { stdio: 'pipe' })
	} catch (error) {
		fail(`解压 ${source} 失败（需要 zstd）：${error.message}`)
	}
}

function main() {
	const options = parseArgs(process.argv.slice(2))
	const manifest = readManifest(options.artifactDir)
	if (!existsSync(join(options.runtime, 'manifest.txt'))) {
		fail(
			`${options.runtime} 里没有 manifest.txt。先把 runtime 树准备好并生成 manifest` +
				'（node webapp/scripts/build-runtime-manifest.mjs --runtime <runtime> --prefix <termux prefix>）',
		)
	}

	// 共享库：解压到 runtime 树里（进 APK 时由 build.mjs 统一按 integrity 再压成 .zst）。
	const libTarget = join(options.runtime, 'usr/lib/libbun.so')
	mkdirSync(dirname(libTarget), { recursive: true })
	decompressZstd(join(options.artifactDir, 'libbun.so.zst'), libTarget)
	chmodSync(libTarget, 0o644)

	const hostTarget = join(options.runtime, 'usr/lib/libbunhost.so')
	copyFileSync(join(options.artifactDir, 'libbunhost.so'), hostTarget)
	chmodSync(hostTarget, 0o644)

	const bunTarget = join(options.runtime, 'usr/bin/bun')
	mkdirSync(dirname(bunTarget), { recursive: true })
	copyFileSync(join(options.artifactDir, 'bun'), bunTarget)
	chmodSync(bunTarget, 0o755)

	const manifestPath = join(options.runtime, 'manifest.txt')
	const before = readFileSync(manifestPath, 'utf8')
	const { text, added } = ensureManifestEntries(before)
	if (added.length > 0) writeFileSync(manifestPath, text)

	console.log(`[libbun-install] 版本 ${manifest.version}，buildId ${manifest.buildId}`)
	console.log(`[libbun-install] usr/bin/bun、usr/lib/libbun.so、usr/lib/libbunhost.so、usr/bin/bunx`)
	console.log(
		added.length > 0
			? `[libbun-install] manifest 新增 ${added.length} 条：${added.join(', ')}`
			: '[libbun-install] manifest 已登记，无改动',
	)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	try {
		main()
	} catch (error) {
		if (error instanceof InstallError) {
			console.error(`[libbun-install] 失败：${error.message}`)
			process.exit(1)
		}
		throw error
	}
}
