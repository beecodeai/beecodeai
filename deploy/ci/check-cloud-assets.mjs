#!/usr/bin/env node
// 构建依赖一致性检查：按 packages.lock.json 的清单对照团队云盘。
//
// 清单是"构建要从云盘取哪些文件"的唯一真源；这里只做一件事——清单要求的文件在云盘上有没有、
// 大小与 sha256 对不对。云盘可以比清单多（旧版本、旧标签、回滚素材），多出来的不报、不处置。
//
// 不下载：逐目录列远端（-o json 带服务端 content_hash），几秒跑完；字节的最终校验仍在构建时
// （verifyAssets 逐字节比对）。云盘以已合并的 PR 为准，所以合并后、上传前这里会红——那是提醒。
//
// 用法：
//   node deploy/ci/check-cloud-assets.mjs [--assets-dir <目录>] [--pull]
//
//   --pull  先把清单涉及的目录从云盘同步到本地资产目录，再比对（新机器准备资产用）。
// 退出码：0 一致；1 不一致或检查无法完成。
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_ASSETS_DIR, REMOTE_ASSETS_DIR, fail } from '../android-runtime/build-common.mjs'
import { lockDirs, readLock } from '../android-runtime/build.mjs'

/**
 * 列云盘某个目录（自动翻页），返回 name → { size, sha256 }。
 *
 * 只认 file 条目；服务端没给 content_hash 时 sha256 记为 null，比对时按"无法确认"报出来。
 */
export function listRemoteDir(remoteDir, { run = spawnSync, pageSize = 500 } = {}) {
	const index = new Map()
	const temp = mkdtempSync(join(tmpdir(), 'cloud139-list-'))
	const pageFile = join(temp, 'page.json')
	try {
		for (let page = 1; ; page += 1) {
			const result = run('cloud139', ['ls', '-p', String(page), '-s', String(pageSize), '-o', pageFile, remoteDir], {
				encoding: 'utf8',
			})
			if (result.error) throw new Error('调用 cloud139 失败：' + result.error.message)
			if (result.status !== 0) {
				const detail = (result.stderr || result.stdout || '').trim()
				// 目录不存在 = 这一类还没上传过（例如刚合并、prebuilt 还没传）：按空目录处理，
				// 让报告点名具体缺哪几个文件，而不是一句"列目录失败"。
				if (detail.includes('文件不存在')) return index
				throw new Error('列云盘目录失败：' + remoteDir + '\n' + detail)
			}
			const listing = JSON.parse(readFileSync(pageFile, 'utf8'))
			const items = listing.items ?? []
			for (const item of items) {
				if (item.type !== 'file') continue
				index.set(item.name, { size: item.size, sha256: item.content_hash ?? null })
			}
			if (items.length < pageSize) break
			if (page > 100) throw new Error('云盘目录翻页过多（>100 页）：' + remoteDir)
		}
	} finally {
		rmSync(temp, { recursive: true, force: true })
	}
	return index
}

/** 清单要求但云盘缺 / 大小不符 / 哈希不符；remote 是 path → { size, sha256 }。 */
export function diffAssets(files, remote) {
	const diffs = []
	for (const entry of files) {
		const found = remote.get(entry.path)
		if (!found) {
			diffs.push(entry.path + '：云盘缺少此文件')
			continue
		}
		if (found.size !== entry.size) {
			diffs.push(`${entry.path}：大小 ${found.size}，清单里是 ${entry.size}`)
			continue
		}
		if (found.sha256 === null) {
			diffs.push(entry.path + '：云盘没有返回 content_hash，无法确认内容')
			continue
		}
		if (found.sha256 !== entry.sha256) diffs.push(entry.path + '：sha256 不符')
	}
	return diffs
}

/** 把清单按目录分组（同步与列目录都按目录走，一级目录之外还有 meilisearch/<版本> 这类）。 */
export function groupByDir(files) {
	const groups = new Map()
	for (const entry of files) {
		const index = entry.path.lastIndexOf('/')
		const dir = index < 0 ? '' : entry.path.slice(0, index)
		if (!groups.has(dir)) groups.set(dir, [])
		groups.get(dir).push(entry)
	}
	return groups
}

function syncFromCloud(dir, target) {
	const result = spawnSync('cloud139', ['sync', `cloud:${REMOTE_ASSETS_DIR}/${dir}`, target, '-r'], { encoding: 'utf8' })
	if (result.error) throw new Error('调用 cloud139 失败：' + result.error.message)
	if (result.status === 0) return
	const detail = (result.stderr || result.stdout || '').trim()
	// 目录不存在 = 这一类还没上传（例如刚合并、prebuilt 还没传）：跳过，最后的比对会点名缺哪几个文件。
	if (detail.includes('文件不存在')) return
	throw new Error('同步 ' + dir + ' 失败：' + detail)
}

function main() {
	const startedAt = Date.now()
	const argv = process.argv.slice(2)
	const assetsDir = argv.includes('--assets-dir')
		? argv[argv.indexOf('--assets-dir') + 1]
		: process.env.BEECODEAI_ANDROID_RUNTIME_DIR || DEFAULT_ASSETS_DIR
	if (!assetsDir) fail('--assets-dir 需要一个值')
	const pull = argv.includes('--pull')

	const lock = readLock()
	const dirs = lockDirs(lock)
	if (pull) {
		console.log(`拉取 ${dirs.length} 个目录到 ${assetsDir}`)
		for (const dir of dirs) {
			mkdirSync(join(assetsDir, dir), { recursive: true })
			syncFromCloud(dir, join(assetsDir, dir))
		}
	}

	const remote = new Map()
	for (const dir of dirs) {
		const listing = listRemoteDir(join(REMOTE_ASSETS_DIR, dir))
		for (const [name, meta] of listing) remote.set(dir ? `${dir}/${name}` : name, meta)
	}

	const diffs = diffAssets(lock.files, remote)
	if (diffs.length > 0) {
		console.error(`FAIL: ${diffs.length} 个文件与 packages.lock.json 不一致（前 10 条）：`)
		for (const diff of diffs.slice(0, 10)) console.error('  - ' + diff)
		console.error('')
		console.error('云盘以已合并的 PR 为准：如果是刚合并、还没上传，见 deploy/android-runtime/README.md 的「云盘资产的提交时机」，补传即可；')
		console.error('本地文件与清单不符时，删掉对应文件再跑 node deploy/ci/check-cloud-assets.mjs --pull。')
		process.exitCode = 1
		return
	}
	console.log(
		`PASS: ${lock.files.length} 个构建依赖与 packages.lock.json 一致（${((Date.now() - startedAt) / 1000).toFixed(1)}s）`,
	)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		main()
	} catch (error) {
		console.error('FAIL: ' + (error && error.message ? error.message : error))
		process.exitCode = 1
	}
}
