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

/**
 * 网盘上仍留着、但运行时里已经移除的包。
 *
 * 44613 把 iproute2 从运行时移除，但阿里云盘目录里的 deb 还在（删网盘文件需要负责人授权）。
 * 在这里显式排除，保证在干净的 .cache 上重跑 update-lock 得到同一份 lock。
 */
const EXCLUDED_PACKAGES = new Set(['iproute2'])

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
	const files = readdirSync(dir).sort()
	const packages = []
	const unmatched = []
	for (const file of files) {
		if (!file.endsWith('.deb')) continue
		const match = DEB_PATTERN.exec(file)
		if (!match) {
			unmatched.push(file)
			continue
		}
		const [, name, version, arch] = match
		if (EXCLUDED_PACKAGES.has(name)) {
			console.warn(`跳过已移除的包：${file}`)
			continue
		}
		const path = join(dir, file)
		packages.push({ package: name, version, arch, file, size: statSync(path).size, sha256: sha256(path) })
	}
	// 网盘上常留有无版本的旧副本（如 termux-licenses.deb），它们不在 lock 里。
	// 只有在存在同名带版本文件时才跳过，否则就是名字写错，照旧报错。
	for (const file of unmatched) {
		const stem = file.slice(0, -'.deb'.length)
		if (!files.some((other) => other.startsWith(stem + '_'))) {
			throw new Error(`无法从文件名解析包信息：${file}`)
		}
		console.warn(`跳过无版本副本：${file}`)
	}
	if (packages.length === 0) throw new Error(`debs 目录是空的：${dir}`)
	// 按包名排序：lock 里一直是这个顺序，按文件名排序会让 libcap / libcap-ng 这类名字互换位置，
	// 每次重算都产生无关 diff。
	packages.sort((a, b) => (a.package < b.package ? -1 : a.package > b.package ? 1 : 0))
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

	// 版本以 meilisearch-android/version.txt 为唯一来源：否则升版本时这里会继续沿用旧版本，
	// 要么把旧版本写回 lock，要么在资产目录里找不到新版本目录而失败。
	const previousMeili = previous.meilisearch
	const binary = previousMeili?.binary ?? 'meilisearch-android-aarch64'
	let pinned = ''
	try {
		pinned = readFileSync(join(REPO_ROOT, 'deploy/meilisearch-android/version.txt'), 'utf8').trim()
	} catch {
		pinned = ''
	}
	const version = /^v\d+\.\d+\.\d+$/.test(pinned) ? pinned : previousMeili?.version
	if (!/^v\d+\.\d+\.\d+$/.test(pinned) && version) {
		console.warn('version.txt 不可用，回退到 lock 里的旧版本：' + version)
	}
	if (!version) throw new Error('无法确定 Meilisearch 版本：version.txt 为空且 lock 里也没有')
	const meili = { ...previousMeili, version, binary }
	const meiliStat = readSingle(join(assetsDir, 'meilisearch', version), binary)

	const lock = {
		schemaVersion: 1,
		termux: { source: previous.termux?.source ?? 'https://packages.termux.dev/apt/termux-main', architecture: 'aarch64', packages },
		pi,
		meilisearch: { ...meili, ...meiliStat },
	}
	const target = join(REPO_ROOT, 'deploy/android-runtime/packages.lock.json')
	// 与仓库里既有的 2 空格缩进保持一致，否则每次重算都会产生整文件 diff。
	writeFileSync(target, `${JSON.stringify(lock, null, 2)}\n`)
	console.log(`已更新 ${target}：deb ${packages.length} 个，Pi ${pi.size} 字节，Meilisearch ${meiliStat.size} 字节`)
}

try {
	main()
} catch (error) {
	console.error(error.message)
	process.exit(1)
}
