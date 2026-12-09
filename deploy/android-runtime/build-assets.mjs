/**
 * 构建资产校验：官方 Termux bootstrap ZIP 的条目/权限/清单解析，以及资产目录逐文件校验。
 *
 * ZIP 只读中央目录与 SYMLINKS.txt，不解压；资产目录按 packages.lock.json 校验大小与 sha256，
 * 所有问题一次列全，避免「改一个再跑一次」。
 */

import { inflateRawSync } from 'node:zlib'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ENGINE_INSTALL_CATALOG } from '../../daemon/src/runtime/engine-install-catalog.js'
import { REMOTE_ASSETS_DIR, fail } from './build-common.mjs'
import { verifyBootstrapAlignment } from './build-elf.mjs'
import { bootstrapFileNameProblem, sha256File } from './build-lock.mjs'

/**
 * 按 lock 校验本地资产目录。所有问题一次列全，避免"改一个再跑一次"。
 * 返回解包/拷贝要用的绝对路径。
 */
/**
 * 读 zip 的中央目录，返回 名称 → unix 权限位（来自 external attributes）。
 *
 * bootstrap 是 Termux 官方产物（3.7k 条目、33 MB），只用来做构建期校验：
 * 必需条目、权限位、路径不带 ..，不在这里解压。
 */
export function readZipEntryTable(buffer) {
	let eocd = -1
	for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65557); index--) {
		if (buffer.readUInt32LE(index) === 0x06054b50) {
			eocd = index
			break
		}
	}
	if (eocd < 0) fail('bootstrap zip 里找不到 EOCD（不是合法 zip）')
	const count = buffer.readUInt16LE(eocd + 10)
	const offset = buffer.readUInt32LE(eocd + 16)
	const entries = new Map()
	let cursor = offset
	for (let index = 0; index < count; index++) {
		if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
			fail('bootstrap zip 中央目录损坏（第 ' + index + ' 条）')
		}
		const method = buffer.readUInt16LE(cursor + 10)
		const compressedSize = buffer.readUInt32LE(cursor + 20)
		const uncompressedSize = buffer.readUInt32LE(cursor + 24)
		const external = buffer.readUInt32LE(cursor + 38)
		const nameLength = buffer.readUInt16LE(cursor + 28)
		const extraLength = buffer.readUInt16LE(cursor + 30)
		const commentLength = buffer.readUInt16LE(cursor + 32)
		const localOffset = buffer.readUInt32LE(cursor + 42)
		const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength)
		entries.set(name, {
			mode: (external >>> 16) & 0o7777,
			method,
			compressedSize,
			uncompressedSize,
			localOffset,
			directory: name.endsWith('/'),
		})
		cursor += 46 + nameLength + extraLength + commentLength
	}
	return entries
}

/** 名称 → unix 权限位；构建期校验只需要权限位。 */
export function readZipEntries(buffer) {
	const entries = new Map()
	for (const [name, info] of readZipEntryTable(buffer)) entries.set(name, info.mode)
	return entries
}

/**
 * 读 zip 里单个条目的内容（bootstrap 里只有 SYMLINKS.txt 需要读，几百 KB）。
 *
 * 这里不引第三方解压库：中央目录给出压缩方法、大小和本地头偏移，stored 直接切片，
 * deflate 用内置 zlib。只支持普通 zip（bootstrap 不会用 ZIP64）。
 */
export function readZipEntryText(buffer, name) {
	const info = readZipEntryTable(buffer).get(name)
	if (!info) fail('bootstrap zip 缺少条目：' + name)
	if (buffer.readUInt32LE(info.localOffset) !== 0x04034b50) fail('bootstrap zip 本地头损坏：' + name)
	const localNameLength = buffer.readUInt16LE(info.localOffset + 26)
	const localExtraLength = buffer.readUInt16LE(info.localOffset + 28)
	const start = info.localOffset + 30 + localNameLength + localExtraLength
	const data = buffer.subarray(start, start + info.compressedSize)
	const content = info.method === 0 ? Buffer.from(data) : inflateRawSync(data)
	if (content.length !== info.uncompressedSize) fail('bootstrap zip 条目大小不符：' + name)
	return content
}

/** SYMLINKS.txt 每行是 "target←link"（link 相对 prefix，可能带 ./）。 */
export function parseSymlinkList(text) {
	const links = []
	for (const line of text.split('\n')) {
		const separator = line.indexOf('\u2190')
		if (separator <= 0) continue
		const target = line.slice(0, separator)
		let link = line.slice(separator + 1)
		if (link.startsWith('./')) link = link.slice(2)
		if (!link) continue
		links.push({ path: link, target })
	}
	return links
}

/** 关键条目的判定：命令、库、链接、证书、软件源公钥。运行时启动自检就查这一组。 */
export function isCriticalBootstrapPath(name) {
	return (
		name.startsWith('bin/') ||
		name.startsWith('lib/') ||
		name.startsWith('libexec/') ||
		name === 'etc/tls/cert.pem' ||
		name === 'etc/apt/sources.list' ||
		name.startsWith('share/termux-keyring/') ||
		name.startsWith('etc/apt/trusted.gpg.d/')
	)
}

/**
 * 启动自检清单 = bootstrap 里的关键文件 + 关键目录下的链接 + 没有任何文件的空目录。
 *
 * 文件只查"在不在、是不是空"，不比对大小/哈希：用户用 pkg upgrade 升过的基础包不能被当成损坏。
 * 空目录必须单列：没有文件路径隐含它（apt.conf.d、var/lib/dpkg/updates 等），
 * 打包丢了目录条目时文件检查发现不了，apt 会在每次使用时整组报错。
 */
export function buildBootstrapCheckList(zipPath) {
	const buffer = readFileSync(zipPath)
	const entries = readZipEntries(buffer)
	const names = [...entries.keys()]
	const files = names.filter((name) => !name.endsWith('/')).filter(isCriticalBootstrapPath)
	const links = parseSymlinkList(readZipEntryText(buffer, 'SYMLINKS.txt').toString('utf8'))
		.map((link) => link.path)
		.filter(isCriticalBootstrapPath)
	const emptyDirs = names
		.filter((name) => name.endsWith('/'))
		.filter((dir) => !names.some((name) => !name.endsWith('/') && name.startsWith(dir)))
	return [...new Set([...files, ...links, ...emptyDirs])].sort()
}

export function verifyBootstrapZip({ path }) {
	const entries = readZipEntries(readFileSync(path))
	const required = ['SYMLINKS.txt', 'bin/bash', 'bin/apt', 'bin/dpkg']
	for (const name of required) {
		if (!entries.has(name)) fail('bootstrap zip 缺少必需条目：' + name)
	}
	for (const name of entries.keys()) {
		if (name.startsWith('/') || name.split('/').includes('..')) {
			fail('bootstrap zip 里有非法路径：' + name)
		}
	}
	const bashMode = entries.get('bin/bash')
	if ((bashMode & 0o100) === 0) fail('bootstrap zip 里 bin/bash 没有可执行位（mode ' + bashMode.toString(8) + '）')
	// 解包时按这份清单设可执行位：bootstra 里 apt methods、gawk 插件等大量文件不在 bin/ 下，
	// 只按目录猜会把它们设成 0600，apt 拉 https 时直接 Permission denied。
	const executables = [...entries.entries()]
		.filter(([name, mode]) => !name.endsWith('/') && (mode & 0o111) !== 0)
		.map(([name]) => name)
		.sort()
	return { entries: entries.size, executables }
}

export function verifyAssets({ assetsDir, lock }) {
	const bootstrapNameProblem = bootstrapFileNameProblem(lock)
	if (bootstrapNameProblem) fail(bootstrapNameProblem)

	const problems = []
	const debs = []
	for (const entry of lock.termux.packages) {
		const path = join(assetsDir, 'debs', entry.file)
		if (!existsSync(path)) {
			problems.push(`缺少 deb：debs/${entry.file}（${entry.package} ${entry.version}）`)
			continue
		}
		const size = statSync(path).size
		if (size !== entry.size) {
			problems.push(`deb 大小不符：debs/${entry.file} 期望 ${entry.size} 实际 ${size}`)
			continue
		}
		const digest = sha256File(path)
		if (digest !== entry.sha256) {
			problems.push(`deb sha256 不符：debs/${entry.file} 期望 ${entry.sha256} 实际 ${digest}`)
			continue
		}
		debs.push({ ...entry, path })
	}

	const piPath = join(assetsDir, 'pi', lock.pi.file)
	if (!existsSync(piPath)) {
		problems.push(`缺少 Pi 归档：pi/${lock.pi.file}`)
	} else {
		const size = statSync(piPath).size
		if (size !== lock.pi.size) problems.push(`Pi 归档大小不符：期望 ${lock.pi.size} 实际 ${size}`)
		else if (sha256File(piPath) !== lock.pi.sha256) problems.push(`Pi 归档 sha256 不符：pi/${lock.pi.file}`)
	}

	// tzdata：Android 没有 IANA zoneinfo，ccusage 解析 --timezone 需要它。
	const tzdataPath = join(assetsDir, 'tzdata', lock.tzdata.file)
	if (!existsSync(tzdataPath)) {
		problems.push(`缺少 tzdata 包：tzdata/${lock.tzdata.file}`)
	} else {
		const size = statSync(tzdataPath).size
		if (size !== lock.tzdata.size) problems.push(`tzdata 包大小不符：期望 ${lock.tzdata.size} 实际 ${size}`)
		else if (sha256File(tzdataPath) !== lock.tzdata.sha256) problems.push(`tzdata 包 sha256 不符：tzdata/${lock.tzdata.file}`)
	}

	// ccusage 同时是桌面安装版本和手机内置版本的唯一来源：锁里的版本必须跟安装目录一致。
	const ccusagePath = join(assetsDir, 'ccusage', lock.ccusage.file)
	if (!existsSync(ccusagePath)) {
		problems.push(`缺少 ccusage 归档：ccusage/${lock.ccusage.file}`)
	} else {
		const size = statSync(ccusagePath).size
		if (size !== lock.ccusage.size) problems.push(`ccusage 归档大小不符：期望 ${lock.ccusage.size} 实际 ${size}`)
		else if (sha256File(ccusagePath) !== lock.ccusage.sha256) problems.push(`ccusage 归档 sha256 不符：ccusage/${lock.ccusage.file}`)
	}
	const catalogCcusageVersion = ENGINE_INSTALL_CATALOG.ccusage?.version?.default
	if (catalogCcusageVersion !== lock.ccusage.version) {
		problems.push(
			`ccusage 版本与安装目录不一致：lock ${lock.ccusage.version}，catalog ${catalogCcusageVersion}`,
		)
	}

	const meiliDir = join(assetsDir, 'meilisearch', lock.meilisearch.version)
	const meiliArtifact = join(meiliDir, lock.meilisearch.artifact)
	if (!existsSync(meiliArtifact)) {
		problems.push(`缺少 Meilisearch 产物：meilisearch/${lock.meilisearch.version}/${lock.meilisearch.artifact}`)
	} else {
		const size = statSync(meiliArtifact).size
		if (size !== lock.meilisearch.size) problems.push(`Meilisearch 大小不符：期望 ${lock.meilisearch.size} 实际 ${size}`)
		else if (sha256File(meiliArtifact) !== lock.meilisearch.sha256) problems.push('Meilisearch sha256 不符：meilisearch/' + lock.meilisearch.version + '/' + lock.meilisearch.artifact)
	}
	// libbun 三件（libbun.so.zst / bun / libbunhost.so）按 buildId + MANIFEST.json 校验：
	// 同一版本目录下会有多次构建，靠 buildId 区分，缺件或 sha 不符直接失败。
	const libbunDir = join(assetsDir, 'libbun', lock.libbun.version, lock.libbun.buildId)
	const libbunManifestPath = join(libbunDir, 'MANIFEST.json')
	if (!existsSync(libbunManifestPath)) {
		problems.push(`缺少 libbun 清单：libbun/${lock.libbun.version}/${lock.libbun.buildId}/MANIFEST.json`)
	} else {
		for (const artifact of lock.libbun.artifacts) {
			const path = join(libbunDir, artifact.file)
			if (!existsSync(path)) {
				problems.push(`缺少 libbun 产物：libbun/${lock.libbun.version}/${lock.libbun.buildId}/${artifact.file}`)
				continue
			}
			const size = statSync(path).size
			if (size !== artifact.size) {
				problems.push(`libbun ${artifact.file} 大小不符：期望 ${artifact.size} 实际 ${size}`)
			} else if (sha256File(path) !== artifact.sha256) {
				problems.push(`libbun ${artifact.file} sha256 不符`)
			}
		}
	}
	if (!existsSync(join(meiliDir, 'build-info.json'))) {
		problems.push(`缺少 meilisearch/${lock.meilisearch.version}/build-info.json（install.mjs 需要它）`)
	}

	const visionModels = []
	for (const entry of lock.vision.models) {
		const path = join(assetsDir, 'vision', entry.file)
		if (!existsSync(path)) {
			problems.push(`缺少 vision 模型：vision/${entry.file}`)
			continue
		}
		const size = statSync(path).size
		if (size !== entry.size) {
			problems.push(`vision 模型大小不符：vision/${entry.file} 期望 ${entry.size} 实际 ${size}`)
			continue
		}
		const digest = sha256File(path)
		if (digest !== entry.sha256) {
			problems.push(`vision 模型 sha256 不符：vision/${entry.file} 期望 ${entry.sha256} 实际 ${digest}`)
			continue
		}
		visionModels.push({ ...entry, path })
	}

	const sysrootDebs = []
	for (const entry of lock.sysroot.packages) {
		const path = join(assetsDir, 'sysroot', entry.file)
		if (!existsSync(path)) {
			problems.push(`缺少 sysroot deb：sysroot/${entry.file}（${entry.package} ${entry.version}）`)
			continue
		}
		const size = statSync(path).size
		if (size !== entry.size) {
			problems.push(`sysroot deb 大小不符：sysroot/${entry.file} 期望 ${entry.size} 实际 ${size}`)
			continue
		}
		const digest = sha256File(path)
		if (digest !== entry.sha256) {
			problems.push(`sysroot deb sha256 不符：sysroot/${entry.file} 期望 ${entry.sha256} 实际 ${digest}`)
			continue
		}
		sysrootDebs.push({ ...entry, path })
	}

	const bootstrapPath = join(assetsDir, 'bootstrap', lock.termuxBootstrap.file)
	let bootstrapExecutables = []
	let bootstrapCheckList = []
	if (!existsSync(bootstrapPath)) {
		problems.push('缺少 Termux bootstrap：bootstrap/' + lock.termuxBootstrap.file)
	} else {
		const size = statSync(bootstrapPath).size
		if (size !== lock.termuxBootstrap.size) {
			problems.push('bootstrap 大小不符：期望 ' + lock.termuxBootstrap.size + ' 实际 ' + size)
		} else if (sha256File(bootstrapPath) !== lock.termuxBootstrap.sha256) {
			problems.push('bootstrap sha256 不符：bootstrap/' + lock.termuxBootstrap.file)
		} else {
			const verified = verifyBootstrapZip({ path: bootstrapPath })
			bootstrapExecutables = verified.executables
			bootstrapCheckList = buildBootstrapCheckList(bootstrapPath)
			problems.push(...verifyBootstrapAlignment({ zipPath: bootstrapPath }))
		}
	}

	// 压缩产物进 APK；官方 ZIP 留作校验和清单来源，不作为安装资产。
	const zstdFile = lock.termuxBootstrap.zstdFile
	const bootstrapZstdPath = zstdFile ? join(assetsDir, 'bootstrap', zstdFile) : ''
	if (!zstdFile) {
		problems.push('packages.lock.json 的 termuxBootstrap 缺少 zstdFile')
	} else if (!existsSync(bootstrapZstdPath)) {
		problems.push('缺少 Termux bootstrap 压缩产物：bootstrap/' + zstdFile)
	} else {
		const size = statSync(bootstrapZstdPath).size
		if (size !== lock.termuxBootstrap.zstdSize) {
			problems.push('bootstrap 压缩产物大小不符：期望 ' + lock.termuxBootstrap.zstdSize + ' 实际 ' + size)
		} else if (sha256File(bootstrapZstdPath) !== lock.termuxBootstrap.zstdSha256) {
			problems.push('bootstrap 压缩产物 sha256 不符：bootstrap/' + zstdFile)
		}
	}

	if (problems.length > 0) {
		fail(
			[
				`本地资产目录不完整：${assetsDir}`,
				...problems.map((p) => `  - ${p}`),
				'',
				`准备方式见 deploy/android-runtime/README.md；同步本机缓存：`,
				`  cloud139 sync cloud:${REMOTE_ASSETS_DIR} "${assetsDir}" -r`,
				`  （sha256 不符时先删掉对应文件再同步；sync 只按修改时间与大小判断）`,
			].join('\n'),
		)
	}
	return {
		debs,
		piPath,
		ccusagePath,
		tzdataPath,
		meiliArtifact,
		libbunDir,
		visionModels,
		sysrootDebs,
		bootstrapPath,
		bootstrapExecutables,
		bootstrapCheckList,
		bootstrapZstdPath,
	}
}
