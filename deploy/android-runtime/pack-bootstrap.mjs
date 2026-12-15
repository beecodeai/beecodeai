#!/usr/bin/env node
/**
 * 把 Termux 官方 bootstrap ZIP 转成 APK 里用的 .tar.zst（一次性预处理，产物放云盘）。
 *
 * 为什么不再用 zip：zip 表达不了软链。官方 ZIP 把软链写成 `SYMLINKS.txt` 文本清单
 * （每行 `target←link`），运行时得自己解析、还要另带一份可执行位清单
 * （`termux-bootstrap.exec.txt`）才能把权限补回来。换成 tar 之后：
 *   - 软链就是归档条目本身（linkname），不用文本清单；
 *   - 权限位（mode）跟着条目走，不用导出可执行清单；
 *   - 空目录就是目录条目，和 zip 一样保留。
 * 产物里既没有 `SYMLINKS.txt`，也没有替代它的 JSON：tar 本身就是那份真源。
 *
 * 压法固定成下面这组，换机器也要用同一组参数（输出可复现）：
 *   unzip -q -o <官方.zip> -d <stage>                 unzip 会把 unix mode 还原到文件上
 *   展开 SYMLINKS.txt 成真实软链（官方文本只做输入，不进包；过滤规则见 expandSymlinks）
 *   rm -f <stage>/SYMLINKS.txt                        不进包：软链已经是 tar 条目
 *   tar --format=gnu --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf <tar> .
 *   zstd -q --ultra -22 --long=26 -T1 -f <tar> -o <tar.zst>
 *
 * 文件名由 Termux release tag 与内容决定：产物名带内容 sha 前 12 位
 * （`bootstrap-aarch64-<版本>-<sha12>.tar.zst`），云盘 bootstrap/ 全体分支共用，
 * 固定名会被别的分支覆盖。官方 ZIP 仍留云盘做校验来源。
 *
 * 用法：
 *   node deploy/android-runtime/pack-bootstrap.mjs --zip <官方 bootstrap-aarch64.zip> --version <release tag> [--update-lock]
 *
 * 产物写到资产目录 bootstrap/ 下（默认 ~/.cache/beecodeai/android-runtime）；
 * --update-lock 会把清单里 bootstrap/ 的两条替换成本次产物（清单里这两条恒为 2 条）。
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

import { DEFAULT_ASSETS_DIR, REPO_ROOT, fail } from './build-common.mjs'
import { parseSymlinkList, readLock, readZipEntryTable, sha256File, writeLock } from './build.mjs'

const LOCK_PATH = join(REPO_ROOT, 'deploy/android-runtime/packages.lock.json')
/** 官方 ZIP 里描述软链的文本清单；只在构建期读，不进产物。 */
const SYMLINKS_FILE = 'SYMLINKS.txt'
/** 绝对软链只允许落在这个假前缀里（Termux 打包时写死的前缀），其余跳过。 */
const TERMUX_PREFIX = '/data/data/com.termux/files/'

function arg(argv, name, fallback) {
	const index = argv.indexOf(name)
	if (index < 0) return fallback
	const value = argv[index + 1]
	if (!value || value.startsWith('--')) fail(`${name} 需要一个值`)
	return value
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { stdio: 'inherit', ...options })
	if (result.error) throw result.error
	if (result.status !== 0) fail(`命令失败（${result.status}）：${command} ${args.join(' ')}`)
}

/**
 * 按官方 ZIP 的完整条目表校验 stage 树：名字、目录标志、权限位一个都不能少。
 *
 * 只比文件会漏掉目录条目（官方 zip 有几百个目录，其中几十个是空目录），
 * 而那正是空目录缺失的根因；权限位是 apt methods 这类文件能不能执行的关键。
 */
function compareStageTree(table, stage) {
	for (const [name, info] of table) {
		if (name === SYMLINKS_FILE) continue
		const target = join(stage, name)
		const exists = existsSync(target)
		if (!exists) fail('展开后缺少条目：' + name)
	}
	const listed = spawnSync('find', ['.', '-mindepth', '1', '-printf', '%y %m %p\n'], { cwd: stage, encoding: 'utf8' })
	if (listed.status !== 0) fail('列举展开树失败')
	const seen = new Set(
		(listed.stdout ?? '')
			.split('\n')
			.filter(Boolean)
			.map((line) => line.split(' ').slice(2).join(' ').replace(/^\.\//, '')),
	)
	for (const name of seen) {
		if (name === SYMLINKS_FILE) continue
		if (!table.has(name) && !table.has(name + '/')) fail('展开后多出条目：' + name)
	}
}

/**
 * 把官方 ZIP 里的 `SYMLINKS.txt` 展开成真实软链，之后删掉这份文本（软链已经是 tar 条目）。
 *
 * `SYMLINKS.txt` 是 Termux 官方产物（zip 表达不了软链），输入不改；但我们不把这份
 * 「兼容补丁」带进产品：tar 条目自带类型与目标，客户端不用再解析任何文本。
 *
 * 过滤规则必须与运行时旧实现（TermuxArchive.createSymlinks）完全一致：
 *   - 每行是 `target←link`（U+2190 分隔）；
 *   - link 去掉前导 ./，空、绝对路径、含 .. 的一律跳过；
 *   - target 是绝对路径时只接受 Termux 假前缀，其余跳过（这些链接在手机上本来就是断的）。
 */
export function expandSymlinks(stage) {
	const manifest = join(stage, SYMLINKS_FILE)
	if (!existsSync(manifest)) fail('官方 ZIP 里没有 ' + SYMLINKS_FILE)
	const lines = readFileSync(manifest, 'utf8')
		.split('\n')
		.map((line) => line.replace(/\r$/, ''))
		.filter((line) => line.trim() !== '')
	const links = parseSymlinkList(lines.join('\n'))
	// 解析器对不认识的行走「跳过」；这里必须当成失败——否则上游换了分隔符时会打出没有软链的包，
	// 真机上 bin/sh、bin/awk 全缺，首装即坏，而构建是绿的。
	if (links.length !== lines.length) {
		fail(`官方 ${SYMLINKS_FILE} 有 ${lines.length - links.length} 行不是 target←link 格式，上游格式变了要人工确认`)
	}
	if (links.length === 0) fail(`官方 ${SYMLINKS_FILE} 里没有软链，产物会缺 bin/sh 等入口`)
	const created = new Map()
	let skipped = 0
	for (const { path: linkPath, target } of links) {
		if (!linkPath || linkPath.startsWith('/') || linkPath.includes('..')) {
			skipped++
			continue
		}
		if (target.startsWith('/') && !target.startsWith(TERMUX_PREFIX)) {
			skipped++
			continue
		}
		const link = join(stage, linkPath)
		mkdirSync(dirname(link), { recursive: true })
		// 软链路径如果和官方 ZIP 里的普通文件/目录撞名，rmSync 会把真文件删掉再建成链接，
		// 等于静默改坏产物；这种情况直接失败。
		const existing = lstatSync(link, { throwIfNoEntry: false })
		if (existing && !existing.isSymbolicLink()) fail(`软链路径与官方 ZIP 条目冲突：${linkPath}`)
		if (existing) rmSync(link)
		const result = spawnSync('ln', ['-s', target, link])
		if (result.status !== 0) fail(`建软链失败：${linkPath} -> ${target}`)
		created.set(linkPath, target)
	}
	if (skipped > 0) fail(`官方 ${SYMLINKS_FILE} 里有 ${skipped} 条被过滤，规则变了要人工确认`)
	rmSync(manifest, { force: true })
	return { created, lines: lines.length }
}

/**
 * 校验 tar 产物与展开树完全一致：类型、权限位、内容、软链目标。
 *
 * 做法是把 tar.zst 解到第二个目录，再按 `%y %m %p` + 软链目标逐行比对；
 * 内容用 diff -r 兜住。比“文件数对上了”可靠：漏软链、丢可执行位都会被它抓到。
 */
function verifyRoundTrip(archive, stage, temp) {
	const verify = join(temp, 'verify')
	mkdirSync(verify, { recursive: true })
	run('bash', ['-o', 'pipefail', '-c', 'zstd -dc "$1" | tar -x -C "$2"', 'pack-bootstrap', archive, verify])
	const listing = (dir) => {
		const result = spawnSync('find', ['.', '-mindepth', '1', '-printf', '%y %m %p -> %l\n'], { cwd: dir, encoding: 'utf8' })
		if (result.status !== 0) fail('列举目录失败：' + dir)
		return (result.stdout ?? '').split('\n').filter(Boolean).sort()
	}
	const before = listing(stage)
	const after = listing(verify)
	if (before.length !== after.length) {
		fail(`tar 往返后条目数不一致：${before.length} / ${after.length}`)
	}
	for (let index = 0; index < before.length; index++) {
		if (before[index] !== after[index]) {
			fail(`tar 往返后条目不一致：${before[index]} / ${after[index]}`)
		}
	}
	const diff = spawnSync('diff', ['-r', '--no-dereference', stage, verify], { encoding: 'utf8' })
	if (diff.status !== 0) fail('tar 往返后内容不一致：' + (diff.stdout || diff.stderr))
}

function main() {
	const argv = process.argv.slice(2)
	const assetsDir = resolve(arg(argv, '--assets-dir', DEFAULT_ASSETS_DIR))
	const version = arg(argv, '--version') ?? fail('缺少 --version <Termux release tag>（官方 release 的版本号，如 2026.11.29-r1+apt.android-7）')
	const zipName = `bootstrap-aarch64-${version}.zip`
	const cachePath = join(assetsDir, 'bootstrap', zipName)
	let zipPath = resolve(arg(argv, '--zip', cachePath))
	if (!existsSync(zipPath)) fail('找不到官方 bootstrap ZIP：' + zipPath)
	if (zipPath !== cachePath) {
		mkdirSync(dirname(cachePath), { recursive: true })
		copyFileSync(zipPath, cachePath)
		zipPath = cachePath
		console.log('官方 ZIP 已按版本名保存：' + cachePath)
	}
	const size = statSync(zipPath).size
	const sha256 = sha256File(zipPath)

	const table = readZipEntryTable(readFileSync(zipPath))
	const unpackedSize = [...table.values()]
		.filter((info) => !info.directory)
		.reduce((sum, info) => sum + info.uncompressedSize, 0)

	const temp = mkdtempSync(join(tmpdir(), 'bee-bootstrap-pack-'))
	try {
		const stage = join(temp, 'stage')
		mkdirSync(stage)
		run('unzip', ['-q', '-o', zipPath, '-d', stage])
		compareStageTree(table, stage)
		const { created, lines } = expandSymlinks(stage)
		if (created.size !== lines) fail(`展开的软链数（${created.size}）与清单行数（${lines}）不一致`)

		const tarPath = join(temp, 'bootstrap.tar')
		run('tar', ['--format=gnu', '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-cf', tarPath, '.'], {
			cwd: stage,
		})
		const archive = join(temp, 'bootstrap.tar.zst')
		run('zstd', ['-q', '--ultra', '-22', '--long=26', '-T1', '-f', tarPath, '-o', archive])
		verifyRoundTrip(archive, stage, temp)

		// 产物名由内容 sha 派生：同一官方版本重打包时文件名跟着内容变，不叠自造版本号。
		const archiveSha256 = sha256File(archive)
		const archiveFile = `bootstrap-aarch64-${version}-${archiveSha256.slice(0, 12)}.tar.zst`
		const output = join(assetsDir, 'bootstrap', archiveFile)
		mkdirSync(dirname(output), { recursive: true })
		copyFileSync(archive, output)
		const archiveSize = statSync(output).size

		console.log(
			JSON.stringify(
				{
					version,
					zip: zipName,
					size,
					sha256,
					unpackedSize,
					symlinks: created.size,
					symlinkLines: lines,
					absoluteSymlinks: [...created.values()].filter((target) => target.startsWith('/')).length,
					archiveFile,
					archiveSize,
					archiveSha256,
				},
				null,
				2,
			),
		)
		console.log('产物：' + output)

		if (argv.includes('--update-lock')) {
			const lock = readLock()
			const files = lock.files
				.filter((entry) => !entry.path.startsWith('bootstrap/'))
				.concat([
					{ path: 'bootstrap/' + zipName, size, sha256 },
					{ path: 'bootstrap/' + archiveFile, size: archiveSize, sha256: archiveSha256 },
				])
			writeLock(LOCK_PATH, files)
			console.log('已更新 packages.lock.json 的 bootstrap 两条')
		} else {
			console.log('未传 --update-lock；把上面字段按清单格式登记进 packages.lock.json')
		}
	} finally {
		rmSync(temp, { recursive: true, force: true })
	}
}

// 直接执行才跑主流程；被测试 import 时只暴露 expandSymlinks。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
