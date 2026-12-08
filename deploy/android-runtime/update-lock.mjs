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

/**
 * 以现有 lock 登记的 file 为准重算 debs 段：目录里多出来的 deb 只告警、不进 lock。
 *
 * 为什么不扫目录决定包集合：资产目录是每台机器一份的缓存，网盘清理干净不代表别人的
 * 缓存也干净。扫目录会把已下线的旧包重新写回 lock（历史上靠一份排除名单兜着，
 * 但那份名单要跟着每次下线手动增长）。升级或换包时用 --add 显式登记新文件。
 */
export function parseDebs(assetsDir, previousPackages = [], addFiles = [], removePackages = []) {
	const dir = join(assetsDir, 'debs')
	if (!existsSync(dir)) throw new Error(`找不到 debs 目录：${dir}`)
	const names = readdirSync(dir)
		.filter((file) => file.endsWith('.deb'))
		.sort()
		.map((file) => normalizeDebFile(dir, file))

	const byFile = new Map()
	for (const entry of previousPackages) {
		if (entry?.file) byFile.set(entry.file, entry)
	}
	for (const packageName of removePackages) {
		let removed = false
		for (const [file, entry] of byFile) {
			if (entry.package === packageName) {
				byFile.delete(file)
				removed = true
			}
		}
		if (!removed) throw new Error(`--remove 找不到已登记的包：${packageName}`)
	}
	for (const file of addFiles) {
		const name = normalizeAssetName(file)
		const parsed = parseDebFileName(name)
		if (!parsed) throw new Error(`--add 的文件名无法解析：${name}`)
		if (!names.includes(name)) throw new Error(`--add 的文件不在 debs 目录：${name}`)
		// 同名包只保留一个版本：--add 就是升级，替换掉旧条目。
		for (const [existingFile, entry] of byFile) {
			if (entry.package === parsed.package) byFile.delete(existingFile)
		}
		byFile.set(name, { ...parsed, file: name })
	}

	const packages = []
	for (const [file] of byFile) {
		const path = join(dir, file)
		if (!existsSync(path)) {
			throw new Error(`lock 登记的 deb 不在目录里：${file}（下载后再跑，或用 --remove 去掉）`)
		}
		packages.push({ ...parseDebFileName(file), file, size: statSync(path).size, sha256: sha256(path) })
	}
	for (const name of names) {
		if (byFile.has(name)) continue
		if (!parseDebFileName(name)) {
			// 缓存里可能留有无版本的旧副本（如 termux-licenses.deb）。
			// 只有在存在同名带版本文件时才跳过，否则就是名字写错，照旧报错。
			const stem = name.slice(0, -'.deb'.length)
			if (!names.some((other) => other.startsWith(stem + '_'))) {
				throw new Error(`无法从文件名解析包信息：${name}`)
			}
			console.warn(`忽略无版本副本：${name}`)
			continue
		}
		console.warn(`忽略未在 lock 登记的包：${name}`)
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
export function buildLock(previous, { packages, pi, meilisearch, libbun, vision, ccusage, tzdata }) {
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
		...(libbun ? { libbun } : {}),
		vision,
		...(ccusage ? { ccusage } : {}),
		...(tzdata ? { tzdata } : {}),
	}
}

function multiArg(argv, name) {
	const values = []
	for (let index = 0; index < argv.length; index += 1) {
		if (argv[index] !== name) continue
		const value = argv[index + 1]
		if (!value || value.startsWith('--')) throw new Error(`${name} 需要一个值`)
		values.push(value)
	}
	return values
}

function main() {
	const argv = process.argv.slice(2)
	const assetsDir = resolve(arg(argv, '--assets-dir', DEFAULT_ASSETS_DIR))
	const previous = JSON.parse(
		readFileSync(join(REPO_ROOT, 'deploy/android-runtime/packages.lock.json'), 'utf8'),
	)
	const packages = parseDebs(
		assetsDir,
		previous.termux?.packages ?? [],
		multiArg(argv, '--add'),
		multiArg(argv, '--remove'),
	)

	const piFile = previous.pi?.file
	if (!piFile) throw new Error('现有 lock 缺少 pi.file，无法沿用 Pi 归档名')
	const pi = { ...previous.pi, ...readSingle(join(assetsDir, 'pi'), piFile) }

	// 版本以 meilisearch-android/version.txt 为唯一来源：否则升版本时这里会继续沿用旧版本，
	// 要么把旧版本写回 lock，要么在资产目录里找不到新版本目录而失败。
	const previousMeili = previous.meilisearch
	// 产物是共享库（整条 server 编进 .so），字段名从 binary 改成 artifact。
	const artifact = previousMeili?.artifact ?? 'libmeilisearch.so'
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
	const meili = { ...previousMeili, version, artifact }
	const meiliStat = readSingle(join(assetsDir, 'meilisearch', version), artifact)

	// libbun：buildId 必须显式给（同一版本目录下有多组构建，猜「最新一个」会装错产物）。
	// 版本以 deploy/libbun/toolchain.lock.json 为唯一来源，和构建脚本同口径。
	const libbunToolchain = JSON.parse(
		readFileSync(join(REPO_ROOT, 'deploy/libbun/toolchain.lock.json'), 'utf8'),
	)
	const libbunVersion = libbunToolchain.bun.version
	const libbunBuildId = arg(argv, '--libbun-build-id', previous.libbun?.buildId)
	if (!libbunBuildId) {
		throw new Error('缺少 libbun buildId：用 --libbun-build-id <12 位> 指定（或让现有 lock 提供）')
	}
	const libbunDir = join(assetsDir, 'libbun', libbunVersion, libbunBuildId)
	const libbunManifest = JSON.parse(readFileSync(join(libbunDir, 'MANIFEST.json'), 'utf8'))
	if (libbunManifest.canary !== false) {
		throw new Error(`libbun MANIFEST.json 的 canary 应为 false，实际 ${libbunManifest.canary}`)
	}
	if (libbunManifest.buildId !== libbunBuildId) {
		throw new Error(
			`libbun MANIFEST.json 的 buildId ${libbunManifest.buildId} 与目录/参数 ${libbunBuildId} 不一致`,
		)
	}
	const libbun = {
		version: libbunVersion,
		buildId: libbunBuildId,
		target: libbunManifest.target,
		artifacts: libbunManifest.files.map(({ file, size, sha256 }) => ({ file, size, sha256 })),
	}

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
		libbun,
		vision: { ...(previous.vision ?? { version: 'PP-OCRv6', license: 'Apache-2.0' }), models: visionModels },
		ccusage,
		tzdata,
	})
	const target = join(REPO_ROOT, 'deploy/android-runtime/packages.lock.json')
	// 与仓库里既有的 2 空格缩进保持一致，否则每次重算都会产生整文件 diff。
	writeFileSync(target, `${JSON.stringify(lock, null, 2)}\n`)
	console.log(`已更新 ${target}：deb ${packages.length} 个，Pi ${pi.size} 字节，ccusage ${ccusage.size} 字节，tzdata ${tzdata.size} 字节，Meilisearch ${meiliStat.size} 字节，libbun ${libbun.buildId}（${libbun.artifacts.length} 件），vision 模型 ${visionModels.length} 个`)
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
