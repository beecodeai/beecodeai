import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_ASSETS_DIR, normalizeAssetName, parseDebFileName } from './build.mjs'

/**
 * 按本地资产目录重建 packages.lock.json。
 *
 * 升级运行时包时用它把版本、大小、sha256 一次性写对，避免手抄。
 * 只读本地目录，不联网；文件名里的 epoch 冒号会被改写成下划线（移动云盘不收冒号）。
 *
 * 用法：node deploy/android-runtime/update-lock.mjs [--assets-dir <目录>]
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')

/**
 * 网盘上仍留着、但运行时里已经移除的包。
 *
 * 44613 把 iproute2 从运行时移除，但网盘与老缓存里还留着这个 deb。
 * 在这里显式排除，保证在带旧副本的目录上重跑 update-lock 得到同一份 lock。
 */
const EXCLUDED_PACKAGES = new Set([
	'iproute2',
	// t45252：tea 不再内置，改由 daemon 按需下载官方制品；网盘/旧缓存里可能还留着这个 deb。
	'tea',
	// t45246：运行时不用的库与工具，连 deb 一起移出 lock（否则每次构建白下载、白解包）。
	// AVIF/AV1、cairo/fontconfig/X11 只服务被删掉的图像链。
	'libavif',
	'libaom',
	'svt-av1',
	'librav1e',
	'libdav1d',
	'libcairo',
	'fontconfig',
	'ttf-dejavu',
	'libx11',
	'libxext',
	'libxrender',
	'libpixman',
])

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

/** 把文件名里的 epoch 冒号改成下划线；目标名已存在时直接报错，不静默覆盖。 */
function normalizeDebFile(dir, file) {
	const name = normalizeAssetName(file)
	if (name === file) return file
	const target = join(dir, name)
	if (existsSync(target)) throw new Error(`文件名只差冒号的重复文件：${file} 与 ${name}`)
	renameSync(join(dir, file), target)
	console.log(`规范化文件名：${file} → ${name}`)
	return name
}

function parseDebs(assetsDir) {
	const dir = join(assetsDir, 'debs')
	if (!existsSync(dir)) throw new Error(`找不到 debs 目录：${dir}`)
	const names = readdirSync(dir)
		.filter((file) => file.endsWith('.deb'))
		.sort()
		.map((file) => normalizeDebFile(dir, file))
	const packages = []
	const unmatched = []
	for (const name of names) {
		const parsed = parseDebFileName(name)
		if (!parsed) {
			unmatched.push(name)
			continue
		}
		if (EXCLUDED_PACKAGES.has(parsed.package)) {
			console.warn(`跳过已移除的包：${name}`)
			continue
		}
		const path = join(dir, name)
		packages.push({ ...parsed, file: name, size: statSync(path).size, sha256: sha256(path) })
	}
	// 缓存里可能留有无版本的旧副本（如 termux-licenses.deb），它们不在 lock 里。
	// 只有在存在同名带版本文件时才跳过，否则就是名字写错，照旧报错。
	for (const name of unmatched) {
		const stem = name.slice(0, -'.deb'.length)
		if (!names.some((other) => other.startsWith(stem + '_'))) {
			throw new Error(`无法从文件名解析包信息：${name}`)
		}
		console.warn(`跳过无版本副本：${name}`)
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

/**
 * 组装新的 lock：只替换本次重算的段，其余段（termuxBootstrap / sysroot / prebuilt 等）
 * 原样保留。
 *
 * 这里用展开 previous 而不是白名单重建：升级某个 deb 时不该把 bootstrap、proot/sysroot
 * 这些没重算的段丢掉——丢一次 lock 就缺段，下一次 readLock 直接失败。
 */
export function buildLock(previous, { packages, pi, meilisearch, vision, ccusage, tzdata }) {
	return {
		...previous,
		schemaVersion: 1,
		termux: {
			source: previous.termux?.source ?? 'https://packages.termux.dev/apt/termux-main',
			architecture: 'aarch64',
			packages,
		},
		pi,
		meilisearch,
		vision,
		...(ccusage ? { ccusage } : {}),
		...(tzdata ? { tzdata } : {}),
	}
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

	// vision 模型：固定两个文件名，版本与许可写在 lock 里，便于 build 校验。
	const visionModels = ['det.onnx', 'rec.onnx'].map((file) => ({
		file,
		...readSingle(join(assetsDir, 'vision'), file),
	}))

	const ccusageFile = previous.ccusage?.file
	if (!ccusageFile) throw new Error('现有 lock 缺少 ccusage.file，无法沿用 ccusage 归档名')
	const ccusage = { ...previous.ccusage, ...readSingle(join(assetsDir, 'ccusage'), ccusageFile) }

	const tzdataFile = previous.tzdata?.file
	if (!tzdataFile) throw new Error('现有 lock 缺少 tzdata.file，无法沿用 tzdata 包名')
	const tzdata = { ...previous.tzdata, ...readSingle(join(assetsDir, 'tzdata'), tzdataFile) }

	const lock = buildLock(previous, {
		packages,
		pi,
		meilisearch: { ...meili, ...meiliStat },
		vision: { ...(previous.vision ?? { version: 'PP-OCRv6', license: 'Apache-2.0' }), models: visionModels },
		ccusage,
		tzdata,
	})
	const target = join(REPO_ROOT, 'deploy/android-runtime/packages.lock.json')
	// 与仓库里既有的 2 空格缩进保持一致，否则每次重算都会产生整文件 diff。
	writeFileSync(target, `${JSON.stringify(lock, null, 2)}\n`)
	console.log(`已更新 ${target}：deb ${packages.length} 个，Pi ${pi.size} 字节，ccusage ${ccusage.size} 字节，tzdata ${tzdata.size} 字节，Meilisearch ${meiliStat.size} 字节，vision 模型 ${visionModels.length} 个`)
}

// 只在直接执行时跑 main：测试要 import buildLock，不能带副作用。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main()
	} catch (error) {
		console.error(error.message)
		process.exit(1)
	}
}
