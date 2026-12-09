#!/usr/bin/env node
/**
 * 把 libbun 三件产物装进 Android runtime assets 树。
 *
 * 与 deploy/meilisearch-android/install.mjs 同一条路子：只把产物放进 runtime 树。
 * 运行树随后由 android-runtime/build.mjs 打成一个 tar.zst，安装器按归档条目落盘。
 *
 * 为什么分发目录里放 libbun.so.zst 而不是 113 MB 的原始 .so：云盘是跨机器共用的，
 * 38 MB 的传输量是 113 MB 的三分之一；解压一次只需要几秒。装进 runtime 树后仍是原始 .so。
 *
 * 用法：node deploy/libbun/install.mjs --runtime <assets/runtime> --artifact-dir <libbun/<版本>/<buildId>>
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 分发目录里允许出现的文件（MANIFEST.json 之外）。 */
export const ARTIFACTS = ['libbun.so.zst', 'bun', 'libbunhost.so']

export class InstallError extends Error {}

function fail(message) {
	throw new InstallError(message)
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

/** 把三件产物装进运行树：bun 可执行、两个 .so 只读、bunx 是指向 bun 的软链。 */
export function installArtifacts({ runtime, artifactDir }) {
	const manifest = readManifest(artifactDir)

	// 共享库：解压到 runtime 树里（随后由 build.mjs 打进 tar.zst）。
	const libTarget = join(runtime, 'usr/lib/libbun.so')
	mkdirSync(dirname(libTarget), { recursive: true })
	decompressZstd(join(artifactDir, 'libbun.so.zst'), libTarget)
	chmodSync(libTarget, 0o644)

	const hostTarget = join(runtime, 'usr/lib/libbunhost.so')
	copyFileSync(join(artifactDir, 'libbunhost.so'), hostTarget)
	chmodSync(hostTarget, 0o644)

	const bunTarget = join(runtime, 'usr/bin/bun')
	mkdirSync(dirname(bunTarget), { recursive: true })
	copyFileSync(join(artifactDir, 'bun'), bunTarget)
	chmodSync(bunTarget, 0o755)

	// Bun 用 argv[0] 结尾判断 bunx（is_bun_x），链接即等价，不需要第二个二进制。
	const bunxTarget = join(runtime, 'usr/bin/bunx')
	rmSync(bunxTarget, { force: true })
	symlinkSync('bun', bunxTarget)

	return manifest
}

function main() {
	const options = parseArgs(process.argv.slice(2))
	const manifest = installArtifacts({ runtime: options.runtime, artifactDir: options.artifactDir })
	console.log(`[libbun-install] 版本 ${manifest.version}，buildId ${manifest.buildId}`)
	console.log('[libbun-install] usr/bin/bun、usr/lib/libbun.so、usr/lib/libbunhost.so、usr/bin/bunx')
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
