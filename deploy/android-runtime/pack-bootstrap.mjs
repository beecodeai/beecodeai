#!/usr/bin/env node
/**
 * 把 Termux 官方 bootstrap ZIP 压成 APK 里用的 .zip.zst（一次性预处理，产物放云盘）。
 *
 * 官方 ZIP 内部是逐文件 Deflate 的，直接套 zstd 几乎压不动；先展成逐项 Stored 的 ZIP，
 * 再整体压缩，33 MB 能压到约 24 MB，手机端仍用现有 ZipInputStream 读取。
 *
 * 压法固定成下面两条命令，换机器也要用同一组参数：
 *   zip -q -0 -X -D -r <stored.zip> .    逐项 Stored，-X 去额外属性，-D 不写目录条目
 *   zstd -q -19 -T1 -f <stored.zip> -o <zst>   级别 19、单线程，输出可复现
 * 不同 zip 写入器（顺序/元数据）和 zstd 版本会差几十 KB，所以 lock 以本脚本产物的实际
 * size/sha256 为准，不拿别的工具压出来的数当标准。
 *
 * 版本与文件名都取 packages.lock.json 的 termuxBootstrap：产物按版本命名
 * （bootstrap-aarch64-<版本>.zip 与同名 .zip.zst），不沿用官方文件名——云盘 bootstrap/
 * 全体分支共用，固定名会被别的分支的升级覆盖，其他分支（含主干）的锁当场校验失败。
 *
 * 用法：
 *   node deploy/android-runtime/pack-bootstrap.mjs --zip <官方 bootstrap-aarch64.zip> [--update-lock]
 *
 * 产物写到资产目录 bootstrap/ 下（默认 ~/.cache/beecodeai/android-runtime），
 * 需要上传云盘后再让其它机器构建；--update-lock 会重写 packages.lock.json 的 termuxBootstrap 段。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_ASSETS_DIR, bootstrapFileName, readLock, readZipEntries, readZipEntryTable, sha256File } from './build.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '../..')
const LOCK_PATH = join(REPO_ROOT, 'deploy/android-runtime/packages.lock.json')

function arg(argv, name, fallback) {
	const index = argv.indexOf(name)
	if (index < 0) return fallback
	const value = argv[index + 1]
	if (!value || value.startsWith('--')) throw new Error(name + ' 需要一个值')
	return value
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { stdio: 'inherit', ...options })
	if (result.error) throw result.error
	if (result.status !== 0) throw new Error('命令失败（' + result.status + '）：' + command + ' ' + args.join(' '))
}

function main() {
	const argv = process.argv.slice(2)
	const lock = readLock()
	const assetsDir = arg(argv, '--assets-dir', DEFAULT_ASSETS_DIR)
	const version = lock.termuxBootstrap.version
	const file = bootstrapFileName(version)
	const cachePath = join(assetsDir, 'bootstrap', file)
	let zipPath = arg(argv, '--zip', cachePath)
	if (!existsSync(zipPath)) throw new Error('找不到官方 bootstrap ZIP：' + zipPath)

	const size = statSync(zipPath).size
	const sha256 = sha256File(zipPath)
	if (lock.termuxBootstrap.size && lock.termuxBootstrap.size !== size) {
		throw new Error(`官方 ZIP 大小和 lock 不一致：${size} != ${lock.termuxBootstrap.size}（lock 的 size/sha256 应填 Termux release 的官方值）`)
	}
	if (lock.termuxBootstrap.sha256 && lock.termuxBootstrap.sha256 !== sha256) {
		throw new Error('官方 ZIP sha256 和 lock 不一致（lock 的 sha256 应填 Termux release 的官方值）')
	}
	if (zipPath !== cachePath) {
		mkdirSync(dirname(cachePath), { recursive: true })
		copyFileSync(zipPath, cachePath)
		zipPath = cachePath
		console.log('官方 ZIP 已按版本名保存：' + cachePath)
	}

	const table = readZipEntryTable(readFileSync(zipPath))
	const unpackedSize = [...table.values()]
		.filter((info) => !info.directory)
		.reduce((sum, info) => sum + info.uncompressedSize, 0)

	const temp = mkdtempSync(join(tmpdir(), 'bee-bootstrap-pack-'))
	try {
		const stage = join(temp, 'stage')
		mkdirSync(stage)
		run('unzip', ['-q', '-o', zipPath, '-d', stage])
		const stored = join(temp, 'bootstrap-stored.zip')
		// -0 逐项不压缩，-X 去掉额外属性，-D 不写目录条目；这样 zstd 才能压出效果。
		run('zip', ['-q', '-0', '-X', '-D', '-r', stored, '.'], { cwd: stage })

		const before = readZipEntries(readFileSync(zipPath))
		const after = readZipEntries(readFileSync(stored))
		const beforeFiles = [...before.keys()].filter((name) => !name.endsWith('/')).sort()
		const afterFiles = [...after.keys()].filter((name) => !name.endsWith('/')).sort()
		if (beforeFiles.join('\n') !== afterFiles.join('\n')) throw new Error('重打包后条目不一致')
		for (const name of beforeFiles) {
			if (before.get(name) !== after.get(name)) throw new Error('重打包后权限位不一致：' + name)
		}

		const zstdPath = join(temp, file + '.zst')
		run('zstd', ['-q', '-19', '-T1', '-f', stored, '-o', zstdPath])
		const check = spawnSync('bash', ['-o', 'pipefail', '-c', 'zstd -dc "$1" | cmp -s - "$2"', 'pack-bootstrap', zstdPath, stored])
		if (check.status !== 0) throw new Error('zstd 产物解压后与中间 ZIP 不一致')

		const output = join(assetsDir, 'bootstrap', file + '.zst')
		mkdirSync(dirname(output), { recursive: true })
		copyFileSync(zstdPath, output)
		const zstdSize = statSync(output).size
		const zstdSha256 = sha256File(output)

		const result = {
			version,
			file,
			size,
			sha256,
			unpackedSize,
			zstdFile: file + '.zst',
			zstdSize,
			zstdSha256,
		}
		console.log(JSON.stringify(result, null, 2))
		console.log('产物：' + output)

		if (argv.includes('--update-lock')) {
			const next = JSON.parse(readFileSync(LOCK_PATH, 'utf8'))
			next.termuxBootstrap = { ...next.termuxBootstrap, ...result }
			writeFileSync(LOCK_PATH, JSON.stringify(next, null, 2) + '\n')
			console.log('已更新 packages.lock.json 的 termuxBootstrap 段')
		} else {
			console.log('未传 --update-lock；把上面字段填进 packages.lock.json 的 termuxBootstrap 段')
		}
	} finally {
		rmSync(temp, { recursive: true, force: true })
	}
}

main()
