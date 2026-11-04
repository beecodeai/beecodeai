import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 按本地资产目录重建 packages.lock.json。
 *
 * 升级运行时包时用它把版本、大小、sha256 一次性写对，避免手抄。
 * 只读本地目录，不联网。
 *
 * 用法：node deploy/android-runtime/update-lock.mjs [--assets-dir <目录>]
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')
const DEFAULT_ASSETS_DIR = join(REPO_ROOT, '.cache/android-runtime')

const DEB_PATTERN = /^(.+?)_(.+?)_(aarch64|all)\.deb$/

function sha256(path) {
	const hash = createHash('sha256')
	hash.update(readFileSync(path))
	return hash.digest('hex')
}

function arg(argv, name, fallback) {
	const index = argv.indexOf(name)
	if (index < 0) return fallback
	const value = argv[index + 1]
	if (!value || value.startsWith('--')) throw new Error(`${name} 需要一个值`)
	return value
}

function parseDebs(assetsDir) {
	const dir = join(assetsDir, 'debs')
	if (!existsSync(dir)) throw new Error(`找不到 debs 目录：${dir}`)
	const packages = []
	for (const file of readdirSync(dir).sort()) {
		if (!file.endsWith('.deb')) continue
		const match = DEB_PATTERN.exec(file)
		if (!match) throw new Error(`无法从文件名解析包信息：${file}`)
		const [, name, version, arch] = match
		const path = join(dir, file)
		packages.push({ package: name, version, arch, file, size: statSync(path).size, sha256: sha256(path) })
	}
	if (packages.length === 0) throw new Error(`debs 目录是空的：${dir}`)
	return packages
}

function readSingle(dir, expectedName) {
	const path = join(dir, expectedName)
	if (!existsSync(path)) throw new Error(`缺少文件：${path}`)
	return { size: statSync(path).size, sha256: sha256(path) }
}

function main() {
	const argv = process.argv.slice(2)
	const assetsDir = resolve(arg(argv, '--assets-dir', DEFAULT_ASSETS_DIR))
	const previous = JSON.parse(
		readFileSync(join(REPO_ROOT, 'deploy/android-runtime/packages.lock.json'), 'utf8'),
	)
	const packages = parseDebs(assetsDir)

	const piFile = previous.pi?.file
	if (!piFile) throw new Error('现有 lock 缺少 pi.file，无法沿用 Pi 归档名')
	const pi = { ...previous.pi, ...readSingle(join(assetsDir, 'pi'), piFile) }

	const meili = previous.meilisearch
	if (!meili?.version || !meili?.binary) throw new Error('现有 lock 缺少 meilisearch.version/binary')
	const meiliStat = readSingle(join(assetsDir, 'meilisearch', meili.version), meili.binary)

	const lock = {
		schemaVersion: 1,
		termux: { source: previous.termux?.source ?? 'https://packages.termux.dev/apt/termux-main', architecture: 'aarch64', packages },
		pi,
		meilisearch: { ...meili, ...meiliStat },
	}
	const target = join(REPO_ROOT, 'deploy/android-runtime/packages.lock.json')
	writeFileSync(target, `${JSON.stringify(lock, null, 1)}\n`)
	console.log(`已更新 ${target}：deb ${packages.length} 个，Pi ${pi.size} 字节，Meilisearch ${meiliStat.size} 字节`)
}

try {
	main()
} catch (error) {
	console.error(error.message)
	process.exit(1)
}
