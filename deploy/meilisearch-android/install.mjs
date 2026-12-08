#!/usr/bin/env node
/**
 * 把内置 Meilisearch 装进 Android runtime assets 树。
 *
 * 产物由 deploy/meilisearch-android/build.mjs 生成；这里只做三件事：
 * 1. 拷贝共享库到 <runtime>/usr/lib/libmeilisearch.so（不需要可执行位）；
 * 2. 拷贝 MIT 许可到 <runtime>/usr/share/licenses/meilisearch/LICENSE.md；
 * 3. 确保 manifest.txt 登记这两个文件——RuntimeInstaller 只安装 manifest 里有的条目，
 *    漏登记等于没打包（这一步最容易漏，本地手工验证时 manifest 可能是旧的、恰好还能用）。
 *
 * 用法：node deploy/meilisearch-android/install.mjs --runtime <assets/runtime> [--artifact <path>]
 */

import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** 产物是共享库：由 App 的 :search 进程 System.load，不可执行。 */
export const ARTIFACT_NAME = 'libmeilisearch.so'
export const ARTIFACT_IN_RUNTIME = 'usr/lib/libmeilisearch.so'
export const LICENSE_IN_RUNTIME = 'usr/share/licenses/meilisearch/LICENSE.md'

/** manifest 行：路径 + 是否可执行（1/0）。 */
export const MANIFEST_ENTRIES = [
	{ path: ARTIFACT_IN_RUNTIME, executable: false },
	{ path: LICENSE_IN_RUNTIME, executable: false },
]

export class InstallError extends Error {}

function fail(message) {
	throw new InstallError(message)
}

export function manifestLine(entry) {
	return `${entry.path}\t${entry.executable ? '1' : '0'}`
}

/** 幂等地补 manifest 条目：已有的不动，缺的追加；返回新文本与新增条目。 */
export function ensureManifestEntries(text, entries = MANIFEST_ENTRIES) {
	const lines = text.length === 0 ? [] : text.replace(/\n$/, '').split('\n')
	const existing = new Set(lines)
	const added = []
	for (const entry of entries) {
		const line = manifestLine(entry)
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
	const options = { runtime: undefined, artifact: undefined }
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index]
		if (arg === '--runtime') {
			const value = argv[index + 1]
			if (!value || value.startsWith('--')) fail('--runtime 需要一个目录')
			options.runtime = resolve(value)
			index += 1
			continue
		}
		if (arg === '--artifact') {
			const value = argv[index + 1]
			if (!value || value.startsWith('--')) fail('--artifact 需要一个文件路径')
			options.artifact = resolve(value)
			index += 1
			continue
		}
		fail(`未知参数：${arg}`)
	}
	if (!options.runtime) fail('缺少 --runtime <assets/runtime>')
	return options
}

/** 读 version.txt，只接受 vX.Y.Z。 */
export function readPinnedVersion(text) {
	const version = text.trim()
	if (!/^v\d+\.\d+\.\d+$/.test(version)) {
		fail(`version.txt 里的版本非法：${JSON.stringify(version)}`)
	}
	return version
}

function main() {
	const options = parseArgs(process.argv.slice(2))
	const version = readPinnedVersion(readFileSync(join(HERE, 'version.txt'), 'utf8'))
	const artifact =
		options.artifact ?? join(HERE, 'build', version, ARTIFACT_NAME)
	const buildInfoPath = join(dirname(artifact), 'build-info.json')
	if (!existsSync(artifact)) {
		fail(`找不到产物：${artifact}。先跑 node deploy/meilisearch-android/build.mjs`)
	}
	if (!existsSync(buildInfoPath)) {
		fail(`找不到 ${buildInfoPath}，无法核对产物来源`)
	}
	const buildInfo = JSON.parse(readFileSync(buildInfoPath, 'utf8'))
	const expected = buildInfo.signature?.version
	if (expected !== version) {
		fail(`产物签名版本 ${expected} 与 version.txt 的 ${version} 不一致`)
	}
	const artifactSha = sha256(readFileSync(artifact))
	if (buildInfo.sha256 !== artifactSha) {
		fail(`产物 sha256 与 build-info.json 不一致：${artifactSha} != ${buildInfo.sha256}`)
	}

	if (!existsSync(join(options.runtime, 'manifest.txt'))) {
		fail(
			`${options.runtime} 里没有 manifest.txt。先把 runtime 树准备好并生成 manifest` +
				'（node webapp/scripts/build-runtime-manifest.mjs --runtime <runtime> --prefix <termux prefix>）',
		)
	}

	const artifactTarget = join(options.runtime, ARTIFACT_IN_RUNTIME)
	mkdirSync(dirname(artifactTarget), { recursive: true })
	copyFileSync(artifact, artifactTarget)
	// 共享库只需要可读；不要给可执行位（它不是可执行文件，给了反而误导）。
	chmodSync(artifactTarget, 0o644)

	const licenseTarget = join(options.runtime, LICENSE_IN_RUNTIME)
	mkdirSync(dirname(licenseTarget), { recursive: true })
	copyFileSync(join(HERE, 'LICENSE.md'), licenseTarget)

	const manifestPath = join(options.runtime, 'manifest.txt')
	const before = readFileSync(manifestPath, 'utf8')
	const { text, added } = ensureManifestEntries(before)
	if (added.length > 0) writeFileSync(manifestPath, text)

	console.log(`[meilisearch-install] 版本 ${version}，sha256 ${artifactSha}`)
	console.log(`[meilisearch-install] 共享库：${artifactTarget}`)
	console.log(`[meilisearch-install] 许可：${licenseTarget}`)
	console.log(
		added.length > 0
			? `[meilisearch-install] manifest 新增 ${added.length} 条：${added.join(', ')}`
			: '[meilisearch-install] manifest 已登记，无改动',
	)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	try {
		main()
	} catch (error) {
		if (error instanceof InstallError) {
			console.error(`[meilisearch-install] 失败：${error.message}`)
			process.exit(1)
		}
		throw error
	}
}
