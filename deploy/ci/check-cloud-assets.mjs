#!/usr/bin/env node
// 构建依赖一致性检查：按 packages.lock.json 从团队云盘同步运行时资产，逐文件核对大小与 sha256。
//
// 这些资产不入库，构建只校验本机缓存与锁是否一致；锁改了但没上传（或传错）时，
// 命中缓存的机器能构建、从云盘同步的机器会缺件。这里按锁核对云盘那一份。
//
// 用法：node deploy/ci/check-cloud-assets.mjs
// 退出码：0 一致；1 不一致或检查无法完成。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REMOTE_ASSETS_DIR, bootstrapFileNameProblem, readLock, sha256File } from '../android-runtime/build.mjs'

const SYNC_DIRS = ['debs', 'sysroot', 'bootstrap', 'pi', 'vision', 'meilisearch', 'libbun', 'ccusage', 'tzdata']

/** 锁里要从云盘获取的条目；prebuilt 由仓库源码在本机构建，不在云盘。 */
export function expectedAssets(lock) {
	const assets = []
	const add = (path, size, sha256) => assets.push({ path, size, sha256 })
	for (const p of lock.termux.packages) add('debs/' + p.file, p.size, p.sha256)
	for (const p of lock.sysroot.packages) add('sysroot/' + p.file, p.size, p.sha256)
	add('pi/' + lock.pi.file, lock.pi.size, lock.pi.sha256)
	add('ccusage/' + lock.ccusage.file, lock.ccusage.size, lock.ccusage.sha256)
	add('tzdata/' + lock.tzdata.file, lock.tzdata.size, lock.tzdata.sha256)
	add(
		'meilisearch/' + lock.meilisearch.version + '/' + lock.meilisearch.artifact,
		lock.meilisearch.size,
		lock.meilisearch.sha256,
	)
	for (const artifact of lock.libbun.artifacts) {
		add(
			'libbun/' + lock.libbun.version + '/' + lock.libbun.buildId + '/' + artifact.file,
			artifact.size,
			artifact.sha256,
		)
	}
	for (const model of lock.vision.models) add('vision/' + model.file, model.size, model.sha256)
	add('bootstrap/' + lock.termuxBootstrap.file, lock.termuxBootstrap.size, lock.termuxBootstrap.sha256)
	add('bootstrap/' + lock.termuxBootstrap.zstdFile, lock.termuxBootstrap.zstdSize, lock.termuxBootstrap.zstdSha256)
	return assets
}

/** 返回与锁不一致的条目；root 是同步后的资产目录。 */
export function diffAssets(assets, root) {
	const diffs = []
	for (const asset of assets) {
		const file = join(root, asset.path)
		if (!existsSync(file)) {
			diffs.push(asset.path + '：云盘缺少此文件')
			continue
		}
		const { size } = statSync(file)
		if (size !== asset.size) {
			diffs.push(`${asset.path}：大小 ${size}，锁里是 ${asset.size}`)
			continue
		}
		if (sha256File(file) !== asset.sha256) diffs.push(asset.path + '：sha256 不符')
	}
	return diffs
}

function syncFromCloud(dir, target) {
	const result = spawnSync('cloud139', ['sync', `cloud:${REMOTE_ASSETS_DIR}/${dir}`, target, '-r'], {
		encoding: 'utf8',
	})
	if (result.error) throw new Error(`调用 cloud139 失败：${result.error.message}`)
	if (result.status !== 0) throw new Error(`同步 ${dir} 失败：${(result.stderr || result.stdout || '').trim()}`)
}

function main() {
	const startedAt = Date.now()
	const root = mkdtempSync(join(tmpdir(), 'beecodeai-cloud-assets-'))
	try {
		const lock = readLock()
		const nameProblem = bootstrapFileNameProblem(lock)
		if (nameProblem) throw new Error(nameProblem)
		const assets = expectedAssets(lock)
		for (const dir of SYNC_DIRS) syncFromCloud(dir, join(root, dir))
		const diffs = diffAssets(assets, root)
		if (diffs.length > 0) {
			console.error(`FAIL: ${diffs.length} 个文件与 packages.lock.json 不一致（前 10 条）：`)
			for (const diff of diffs.slice(0, 10)) console.error('  - ' + diff)
			process.exitCode = 1
			return
		}
		console.log(
			`PASS: ${assets.length} 个构建依赖与 packages.lock.json 一致（${((Date.now() - startedAt) / 1000).toFixed(1)}s）`,
		)
	} catch (error) {
		console.error('FAIL: ' + (error && error.message ? error.message : error))
		process.exitCode = 1
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
