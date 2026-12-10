#!/usr/bin/env node
/**
 * 按本地资产目录重算 packages.lock.json（构建要从云盘取的文件清单）。
 *
 * 升级运行时包时用它把 size / sha256 一次性写对，避免手抄；只读本地目录，不联网。
 * 文件名里的 epoch 冒号会被改写成下划线（移动云盘不收冒号）。
 *
 * 用法：
 *   node deploy/android-runtime/update-lock.mjs [--assets-dir <目录>] [--add <文件或目录>]... [--remove <路径>]...
 *
 * - 不带 --add / --remove：只重算已登记文件的 size / sha256。
 * - --add <文件>：登记这个文件；--add <目录>：递归登记目录下全部文件。
 * - --remove <路径>：删除该条目；--remove <目录>：删除该目录下全部条目。
 * - deb 同包名只保留一个版本：--add 新版本时替换旧条目。
 *
 * 写盘前先用同一组读取函数跑一遍（bootstrap / ccusage / libbun / Meilisearch / prebuilt /
 * vision 都必须能读出来），写进去读不出来的名字直接拒绝登记。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_ASSETS_DIR, REPO_ROOT, fail } from './build-common.mjs'
import {
	LOCK_SCHEMA_VERSION,
	bootstrapFiles,
	ccusageFile,
	debPackageName,
	libbunDir,
	meilisearchFiles,
	normalizeAssetName,
	prebuiltFiles,
	readLock,
	singleFile,
	verifyLockShape,
	visionModels,
	writeLock,
} from './build-lock.mjs'

const LOCK_PATH = join(REPO_ROOT, 'deploy/android-runtime/packages.lock.json')

/** 清单只认这几类目录；放错目录的文件没有消费者，登记时就拒绝。 */
const ASSET_DIRS = new Set([
	'debs',
	'sysroot',
	'bootstrap',
	'pi',
	'ccusage',
	'tzdata',
	'vision',
	'meilisearch',
	'libbun',
	'prebuilt',
])

function arg(argv, name, fallback) {
	const index = argv.indexOf(name)
	if (index < 0) return fallback
	const value = argv[index + 1]
	if (!value || value.startsWith('--')) fail(name + ' 需要一个值')
	return value
}

function multiArg(argv, name) {
	const values = []
	for (let index = 0; index < argv.length; index += 1) {
		if (argv[index] !== name) continue
		const value = argv[index + 1]
		if (!value || value.startsWith('--')) fail(name + ' 需要一个值')
		values.push(value)
	}
	return values
}

function sha256File(path) {
	const hash = createHash('sha256')
	hash.update(readFileSync(path))
	return hash.digest('hex')
}

/** 把文件名里的 epoch 冒号改成下划线；目标名已存在时直接报错，不静默覆盖。 */
function normalizeDebFile(dir, file) {
	const name = normalizeAssetName(file)
	if (name === file) return file
	const target = join(dir, name)
	if (existsSync(target)) fail(`文件名只差冒号的重复文件：${file} 与 ${name}`)
	renameSync(join(dir, file), target)
	console.log(`规范化文件名：${file} → ${name}`)
	return name
}

function walkFiles(dir, base = dir) {
	const output = []
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith('.')) continue
		const absolute = join(dir, entry.name)
		if (entry.isDirectory()) output.push(...walkFiles(absolute, base))
		else if (entry.isFile()) output.push(relative(base, absolute))
	}
	return output
}

/** --add 的目标 → 相对资产目录的文件列表（目录递归）。 */
function resolveAddTarget(assetsDir, target) {
	const absolute = resolve(assetsDir, target)
	if (!existsSync(absolute)) fail(`--add 的文件不在本地资产目录：${absolute}`)
	if (statSync(absolute).isDirectory()) {
		const files = walkFiles(absolute)
		if (files.length === 0) fail(`--add 的目录是空的：${absolute}`)
		return files.map((file) => relative(assetsDir, join(absolute, file)))
	}
	return [relative(assetsDir, absolute)]
}

/**
 * 按本地资产目录重算清单条目：移除、加入（目录递归）、deb 同包名替换。
 *
 * 纯函数（不写盘），命令行入口负责参数与写回；测试直接断言这里的语义。
 * 返回的条目只有 path，size / sha256 由调用方按本地文件重算。
 */
export function applyChanges({ lock, assetsDir, adds = [], removes = [] }) {
	const entries = new Map(lock.files.map((entry) => [entry.path, { path: entry.path }]))

	const normalize = (target) => target.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '')

	for (const target of removes) {
		const normalized = normalize(target)
		const removed = [...entries.keys()].filter((path) => path === normalized || path.startsWith(normalized + '/'))
		if (removed.length === 0) throw new Error(`--remove 找不到已登记的条目：${target}`)
		for (const path of removed) entries.delete(path)
	}

	for (const target of adds) {
		for (const path of resolveAddTarget(assetsDir, target)) {
			if (path.startsWith('debs/')) {
				const packageName = debPackageName(path)
				if (!packageName) throw new Error(`无法从文件名解析包名（第一个 _ 之前）：${path}`)
				// 同一个包只保留一个版本：--add 就是升级，替换掉旧条目。
				for (const [existing] of entries) {
					if (existing === path) continue
					if (existing.startsWith('debs/') && debPackageName(existing) === packageName) entries.delete(existing)
				}
			}
			entries.set(path, { path })
		}
	}

	// 全部条目重算：清单里的每个文件都必须在本地存在，缺件直接报错（不给半个清单）。
	const files = []
	for (const [path, entry] of entries) {
		const absolute = join(assetsDir, path)
		if (!existsSync(absolute)) {
			throw new Error(`清单登记的文件不在本地资产目录：${path}（先同步/构建，或用 --remove 去掉）`)
		}
		files.push({ ...entry, size: statSync(absolute).size, sha256: sha256File(absolute) })
	}
	return files
}

function main() {
	const argv = process.argv.slice(2)
	const assetsDir = resolve(arg(argv, '--assets-dir', DEFAULT_ASSETS_DIR))
	const adds = multiArg(argv, '--add')
	const removes = multiArg(argv, '--remove')

	const lock = readLock()

	// 文件名里的 epoch 冒号先规范化：清单里存的必须是云盘上真实的名字。
	const debsDir = join(assetsDir, 'debs')
	if (existsSync(debsDir)) {
		for (const file of readdirSync(debsDir)) {
			if (file.includes(':')) normalizeDebFile(debsDir, file)
		}
	}

	const files = applyChanges({ lock, assetsDir, adds, removes })

	const candidate = { schemaVersion: LOCK_SCHEMA_VERSION, files }
	verifyLockShape(candidate)
	for (const entry of files) {
		const top = entry.path.split('/')[0]
		if (!ASSET_DIRS.has(top)) fail(`不认识的资产目录：${entry.path}（允许：${[...ASSET_DIRS].join('、')}）`)
	}
	// 同一组读取函数跑一遍：写进去读不出来，就是名字/组合不合法。
	bootstrapFiles(candidate)
	ccusageFile(candidate)
	singleFile(candidate, 'pi')
	singleFile(candidate, 'tzdata')
	prebuiltFiles(candidate)
	if (visionModels(candidate).length === 0) fail('清单里没有 vision 模型')
	const libbun = libbunDir(candidate)
	const toolchain = JSON.parse(readFileSync(join(REPO_ROOT, 'deploy/libbun/toolchain.lock.json'), 'utf8'))
	if (libbun.version !== toolchain.bun.version) {
		fail(`libbun 目录版本 ${libbun.version} 与工具链 ${toolchain.bun.version} 不一致`)
	}
	const meiliVersion = readFileSync(join(REPO_ROOT, 'deploy/meilisearch-android/version.txt'), 'utf8').trim()
	meilisearchFiles(candidate, meiliVersion)

	writeLock(LOCK_PATH, files)
	console.log(`已更新 ${LOCK_PATH}：${files.length} 个文件`)
}
