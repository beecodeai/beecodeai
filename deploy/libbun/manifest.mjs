#!/usr/bin/env node
/**
 * 生成 libbun 分发的 MANIFEST.json（build.sh 的最后一步）。
 *
 * 为什么要清单而不是只给 sha 文件：云盘同一个版本目录下会有多个 buildId，安装期要能
 * 一次核对「这一组三件是同一次构建」——版本、target、bun commit、rustc、canary 口径和
 * 每个文件的 size+sha256 都在这里，install.mjs 缺一项就失败。
 *
 * 用法：node deploy/libbun/manifest.mjs --out <dist> --build-id <12 位> --bun-commit <sha> --rustc "<rustc --version>"
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** 分发目录里的三个文件；顺序也是 install.mjs 的安装顺序。 */
export const ARTIFACTS = ['libbun.so.zst', 'bun', 'libbunhost.so']

/** 与 toolchain.lock.json 的 artifact 段保持一致。 */
export const TARGET = 'aarch64-linux-android28'

function arg(argv, name, fallback) {
	const index = argv.indexOf(name)
	if (index < 0) {
		if (fallback !== undefined) return fallback
		throw new Error(`缺少 ${name}`)
	}
	const value = argv[index + 1]
	if (!value || value.startsWith('--')) throw new Error(`${name} 需要一个值`)
	return value
}

export function manifestEntry(dir, file) {
	const path = join(dir, file)
	if (!existsSync(path)) throw new Error(`缺少产物：${path}（先跑 build.sh 的构建步骤）`)
	const bytes = readFileSync(path)
	return {
		file,
		size: statSync(path).size,
		sha256: createHash('sha256').update(bytes).digest('hex'),
	}
}

function main() {
	const argv = process.argv.slice(2)
	const out = resolve(arg(argv, '--out'))
	const lock = JSON.parse(readFileSync(join(HERE, 'toolchain.lock.json'), 'utf8'))
	const manifest = {
		name: 'libbun',
		version: lock.bun.version,
		target: TARGET,
		buildId: arg(argv, '--build-id'),
		// 关掉 canary 是 release 口径的一部分：canary 构建会打开 CI_ASSERT，行为与上游发布版不同。
		canary: false,
		bunCommit: arg(argv, '--bun-commit', lock.bun.commit),
		rustc: arg(argv, '--rustc'),
		// 补丁集决定二进制行为，列出来才能从清单追溯到「这版 properties 从哪来」。
		patches: ['libbun-embed.patch', 'libbun-shebang.patch'],
		files: ARTIFACTS.map((file) => manifestEntry(out, file)),
	}
	const payload = `${JSON.stringify(manifest, null, 2)}\n`
	writeFileSync(join(out, 'MANIFEST.json'), payload)
	console.log(`MANIFEST.json：${manifest.version} buildId ${manifest.buildId}`)
	for (const entry of manifest.files) console.log(`  ${entry.file}  ${entry.size}  ${entry.sha256}`)
}

if (process.argv[1] && resolve(process.argv[1]) === join(HERE, 'manifest.mjs')) {
	try {
		main()
	} catch (error) {
		console.error(`[libbun-manifest] 失败：${error.message}`)
		process.exit(1)
	}
}
