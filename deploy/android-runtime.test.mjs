import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import test from 'node:test'
import { checkApkRuntimeAssets } from '../webapp/scripts/check-apk-runtime-assets.mjs'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	ELF_ALIGNMENT_ALLOWLIST,
	RuntimeBuildError,
	classifyElf,
	patchElfRpaths,
	readElfDynamicInfo,
	bootstrapFileName,
	bootstrapFileNameProblem,
	bootstrapZstdFileName,
	buildBootstrapCheckList,
	copyPrefixFiles,
	installScreen,
	isCriticalBootstrapPath,
	prunePiRuntime,
	readElfLoadAligns,
	normalizeAssetName,
	packRuntimeAssets,
	parseDebFileList,
	parseDebFileName,
	extractPrefix,
	extractSysroot,
	materializeCache,
	parseSymlinkList,
	readLock,
	readZipEntries,
	readZipEntryText,
	sha256File,
	sysrootCacheKey,
	verifyAssets,
	verifyBootstrapZip,
	verifyElfAlignment,
	verifyPrebuilt,
	verifyPackedArchive,
	verifyRuntime,
	materializePrefixLinks,
} from './android-runtime/build.mjs'
import { buildLock, parseDebs } from './android-runtime/update-lock.mjs'

/** 最小 bootstrap zip（4 个条目，stored）：用例只关心条目与权限位，不关心真实内容。 */
const BOOTSTRAP_ZIP = Buffer.from(
	'UEsDBBQAAAAAAAAAIQAAAAAAAAAAAAAAAAAMAAAAU1lNTElOS1MudHh0UEsDBBQAAAAAAAAAIQDcggW+BAAAAAQAAAAIAAAAYmluL2Jhc2hiYXNoUEsDBBQAAAAAAAAAIQDWtAPOAwAAAAMAAAAHAAAAYmluL2FwdGFwdFBLAwQUAAAAAAAAACEAj5EulAQAAAAEAAAACAAAAGJpbi9kcGtnZHBrZ1BLAQIUAxQAAAAAAAAAIQAAAAAAAAAAAAAAAAAMAAAAAAAAAAAAAACAgQAAAABTWU1MSU5LUy50eHRQSwECFAMUAAAAAAAAACEA3IIFvgQAAAAEAAAACAAAAAAAAAAAAAAAwIEqAAAAYmluL2Jhc2hQSwECFAMUAAAAAAAAACEA1rQDzgMAAAADAAAABwAAAAAAAAAAAAAAwIFUAAAAYmluL2FwdFBLAQIUAxQAAAAAAAAAIQCPkS6UBAAAAAQAAAAIAAAAAAAAAAAAAADAgXwAAABiaW4vZHBrZ1BLBQYAAAAABAAEANsAAACmAAAAAAA=',
	'base64',
)

/** verifyRuntime 的 lock 最小夹具：这一组用例只关心其它校验，vision 模型用空列表。 */
const EMPTY_VISION_LOCK = { vision: { models: [] } }

/** 最小 ELF：一个 PT_LOAD，指定 p_align；用来验证 16 KB 对齐扫描。 */
function fakeElf(align, { elfClass = 2, elfType = 2 } = {}) {
	const buffer = Buffer.alloc(64 + 56)
	Buffer.from([0x7f, 0x45, 0x4c, 0x46, elfClass, 1, 1]).copy(buffer, 0)
	buffer.writeUInt16LE(elfType, 16)
	buffer.writeUInt16LE(0xb7, 18)
	buffer.writeUInt32LE(1, 20)
	buffer.writeBigUInt64LE(64n, 32)
	buffer.writeUInt16LE(64, 52)
	buffer.writeUInt16LE(56, 54)
	buffer.writeUInt16LE(1, 56)
	buffer.writeUInt32LE(1, 64)
	buffer.writeBigUInt64LE(BigInt(align), 64 + 48)
	return buffer
}

test('verifyElfAlignment 拦下 4 KB 对齐，允许清单里的文件不报', (t) => {
	const root = workspace(t)
	write(join(root, 'usr/bin/bun'), fakeElf(0x4000))
	write(join(root, 'usr/bin/git'), fakeElf(0x1000))
	assert.deepEqual(readElfLoadAligns(join(root, 'usr/bin/bun')), [0x4000])
	assert.equal(readElfLoadAligns(join(root, 'usr/bin/not-elf')), null)

	const problems = verifyElfAlignment({ root })
	assert.equal(problems.length, 1)
	assert.match(problems[0], /usr\/bin\/git/)

	// 允许清单内的文件（不参与启动/不加载）不报。
	write(join(root, 'usr/lib/libandroid-spawn.so'), fakeElf(0x1000))
	write(join(root, 'pi/node_modules/a/native/linux/prebuilds/linux-x64/x.node'), fakeElf(0x1000))
	// 32 位 ELF（arm64 不加载）和 ET_REL 目标文件（没有 LOAD 段）不参与检查。
	write(join(root, 'usr/libexec/proot/loader32'), fakeElf(0x1000, { elfClass: 1 }))
	write(join(root, 'usr/lib/python3.14/config/python.o'), fakeElf(0x1000, { elfType: 1 }))
	assert.equal(verifyElfAlignment({ root }).length, 1)
	assert.equal(ELF_ALIGNMENT_ALLOWLIST.length, 2)
})

function workspace(t) {
	const root = mkdtempSync(join(tmpdir(), 'android-runtime-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	return root
}

function write(path, contents, mode) {
	mkdirSync(join(path, '..'), { recursive: true })
	writeFileSync(path, contents)
	if (mode !== undefined) chmodSync(path, mode)
}

/** 造一份只含一个 deb、一个 Pi 归档、一个 Meilisearch 产物的最小 lock 与资产目录。 */
function makeAssets(t) {
	const root = workspace(t)
	const assetsDir = join(root, 'assets')
	write(join(assetsDir, 'debs/demo_1.0_aarch64.deb'), 'deb-bytes', 0o644)
	write(join(assetsDir, 'pi/pi-1.4.0-node_modules.tar.zst'), 'pi-bytes', 0o644)
	write(join(assetsDir, 'ccusage/ccusage-linux-arm64-20.1.2.tgz'), 'ccusage-bytes', 0o644)
	write(join(assetsDir, 'tzdata/tzdata_2026f-0+deb13u1_all.deb'), 'tzdata-bytes', 0o644)
	write(join(assetsDir, 'meilisearch/v1.56.1/libmeilisearch.so'), 'meili-bytes', 0o644)
	write(join(assetsDir, 'meilisearch/v1.56.1/build-info.json'), '{}', 0o644)
	// libbun 三件（launcher + 运行时 + ART 宿主）：按 buildId 分目录，MANIFEST.json 是安装期核对来源。
	const libbunVersion = '1.4.5'
	const libbunBuildId = 'aaaaaaaaaaaa'
	const libbunFiles = {
		'libbun.so.zst': 'libbun-zst-bytes',
		bun: 'bun-launcher-bytes',
		'libbunhost.so': 'libbunhost-bytes',
	}
	for (const [file, content] of Object.entries(libbunFiles)) {
		write(join(assetsDir, 'libbun', libbunVersion, libbunBuildId, file), content, 0o644)
	}
	const libbunArtifacts = Object.keys(libbunFiles).map((file) => {
		const path = join(assetsDir, 'libbun', libbunVersion, libbunBuildId, file)
		return { file, size: statSync(path).size, sha256: sha256File(path) }
	})
	write(
		join(assetsDir, 'libbun', libbunVersion, libbunBuildId, 'MANIFEST.json'),
		JSON.stringify({ version: libbunVersion, target: 'aarch64-linux-android28', buildId: libbunBuildId, canary: false, files: libbunArtifacts }),
		0o644,
	)
	const version = '2026.11.29-r1+apt.android-7'
	const bootstrapFile = bootstrapFileName(version)
	write(join(assetsDir, 'bootstrap/' + bootstrapFile), BOOTSTRAP_ZIP)
	// zst 文件名按内容 sha 派生：先落到临时名算 sha，再改成正式名。
	const zstdTemp = join(assetsDir, 'bootstrap/.zstd-temp')
	write(zstdTemp, 'bootstrap-zstd-bytes')
	const zstdSha256 = sha256File(zstdTemp)
	const bootstrapZstdFile = bootstrapZstdFileName(version, zstdSha256)
	renameSync(zstdTemp, join(assetsDir, 'bootstrap/' + bootstrapZstdFile))
	const lock = {
		schemaVersion: 1,
		termuxBootstrap: {
			version,
			file: bootstrapFile,
			size: BOOTSTRAP_ZIP.length,
			sha256: sha256File(join(assetsDir, 'bootstrap/' + bootstrapFile)),
			zstdFile: bootstrapZstdFile,
			zstdSize: 20,
			zstdSha256,
		},
		termux: { packages: [{ package: 'demo', version: '1.0', arch: 'aarch64', file: 'demo_1.0_aarch64.deb', size: 9, sha256: sha256File(join(assetsDir, 'debs/demo_1.0_aarch64.deb')) }] },
		pi: { version: '1.4.0', file: 'pi-1.4.0-node_modules.tar.zst', size: 8, sha256: sha256File(join(assetsDir, 'pi/pi-1.4.0-node_modules.tar.zst')) },
		ccusage: { version: '20.1.2', file: 'ccusage-linux-arm64-20.1.2.tgz', size: 13, sha256: sha256File(join(assetsDir, 'ccusage/ccusage-linux-arm64-20.1.2.tgz')) },
		tzdata: { version: '2026f-0+deb13u1', file: 'tzdata_2026f-0+deb13u1_all.deb', size: 12, sha256: sha256File(join(assetsDir, 'tzdata/tzdata_2026f-0+deb13u1_all.deb')) },
		meilisearch: { version: 'v1.56.1', artifact: 'libmeilisearch.so', size: 11, sha256: sha256File(join(assetsDir, 'meilisearch/v1.56.1/libmeilisearch.so')) },
		libbun: { version: libbunVersion, buildId: libbunBuildId, target: 'aarch64-linux-android28', artifacts: libbunArtifacts },
		vision: { models: [] },
		sysroot: { packages: [] },
		prebuilt: { files: [] },
	}
	return { root, assetsDir, lock }
}

test('update-lock 只替换重算段，保留 bootstrap/sysroot/prebuilt', () => {
	const previous = {
		schemaVersion: 1,
		termuxBootstrap: { version: 'x', file: 'bootstrap.zip', size: 1, sha256: 'a' },
		sysroot: { packages: [{ package: 'sysroot-demo' }] },
		prebuilt: { files: [{ file: 'linux-run' }] },
		termux: { source: 'https://example.invalid', architecture: 'aarch64', packages: [] },
		pi: { file: 'pi-old.tar.zst' },
		ccusage: { file: 'ccusage-old.tgz' },
		tzdata: { file: 'tzdata-old.deb' },
		meilisearch: { version: 'v1.0.0' },
		vision: { models: [] },
	}
	const lock = buildLock(previous, {
		packages: [{ package: 'demo', version: '1.0' }],
		pi: { file: 'pi-new.tar.zst' },
		ccusage: { file: 'ccusage-new.tgz' },
		tzdata: { file: 'tzdata-new.deb' },
		meilisearch: { version: 'v2.0.0' },
		vision: { models: [] },
	})
	assert.deepEqual(lock.termuxBootstrap, previous.termuxBootstrap)
	assert.deepEqual(lock.sysroot, previous.sysroot)
	assert.deepEqual(lock.prebuilt, previous.prebuilt)
	assert.equal(lock.termux.packages[0].package, 'demo')
	assert.equal(lock.pi.file, 'pi-new.tar.zst')
	assert.equal(lock.ccusage.file, 'ccusage-new.tgz')
	assert.equal(lock.tzdata.file, 'tzdata-new.deb')
	assert.equal(lock.meilisearch.version, 'v2.0.0')
})

test('bootstrap 文件名由版本与内容派生，构建校验拒绝固定名', (t) => {
	assert.equal(bootstrapFileName('2026.11.29-r1+apt.android-7'), 'bootstrap-aarch64-2026.11.29-r1+apt.android-7.zip')
	// zst 文件名带内容 sha 前 12 位：同一官方版本重打包时靠内容区分，不往版本号上叠自造序号。
	assert.equal(
		bootstrapZstdFileName('2026.11.29-r1+apt.android-7', 'da648794745ee5a25941f22f86f603fb019e59138e6992d59e69e7b471df6b48'),
		'bootstrap-aarch64-2026.11.29-r1+apt.android-7-da648794745e.zip.zst',
	)

	const { assetsDir, lock } = makeAssets(t)
	assert.doesNotThrow(() => verifyAssets({ assetsDir, lock }))

	// 云盘 bootstrap/ 全体分支共用：固定名会被别的分支的升级覆盖，用资产之前就拒绝。
	const fixedName = { ...lock, termuxBootstrap: { ...lock.termuxBootstrap, file: 'bootstrap-aarch64.zip' } }
	assert.match(bootstrapFileNameProblem(fixedName), /termuxBootstrap\.file 应为 bootstrap-aarch64-/)
	assert.throws(() => verifyAssets({ assetsDir, lock: fixedName }), /termuxBootstrap\.file 应为/)

	const wrongZstd = { ...lock, termuxBootstrap: { ...lock.termuxBootstrap, zstdFile: 'bootstrap-aarch64.zip.zst' } }
	assert.throws(() => verifyAssets({ assetsDir, lock: wrongZstd }), /termuxBootstrap\.zstdFile 应为/)
})

test('自检清单包含没有任何文件的空目录', (t) => {
	const root = workspace(t)
	const src = join(root, 'src')
	write(join(src, 'SYMLINKS.txt'), '')
	write(join(src, 'bin/bash'), 'bash', 0o755)
	write(join(src, 'bin/apt'), 'apt', 0o755)
	write(join(src, 'bin/dpkg'), 'dpkg', 0o755)
	write(join(src, 'etc/apt/sources.list'), 'deb https://example.invalid stable main')
	write(join(src, 'etc/apt/trusted.gpg.d/key.gpg'), 'key')
	write(join(src, 'share/doc/grep/README'), 'doc')
	write(join(src, 'var/lib/dpkg/updates/0000'), '')
	mkdirSync(join(src, 'etc/apt/apt.conf.d'), { recursive: true })
	mkdirSync(join(src, 'var/lib/dpkg/triggers'), { recursive: true })
	const zipPath = join(root, 'bootstrap.zip')
	execFileSync('zip', ['-qr0', zipPath, '.'], { cwd: src })

	const list = buildBootstrapCheckList(zipPath)
	// 没有文件路径隐含的空目录必须进清单：打包丢了目录条目时，文件检查发现不了。
	assert.ok(list.includes('etc/apt/apt.conf.d/'), '缺少 etc/apt/apt.conf.d/')
	assert.ok(list.includes('var/lib/dpkg/triggers/'), '缺少 var/lib/dpkg/triggers/')
	// 有文件的目录由文件检查覆盖，不重复列目录条目。
	assert.ok(!list.includes('etc/apt/'), 'etc/apt/ 有文件，不该列目录条目')
	assert.ok(!list.includes('share/doc/grep/'), 'share/doc/grep/ 有文件，不该列目录条目')
	assert.ok(list.includes('bin/bash'))
})

test('升级中间态（version 已是新版、file 还是上一版）能通过 readLock', (t) => {
	const { lock } = makeAssets(t)
	const repoRoot = workspace(t)
	const lockDir = join(repoRoot, 'deploy/android-runtime')
	mkdirSync(lockDir, { recursive: true })
	writeFileSync(
		join(lockDir, 'packages.lock.json'),
		JSON.stringify({
			...lock,
			termuxBootstrap: {
				...lock.termuxBootstrap,
				file: 'bootstrap-aarch64-2026.11.15-r1+apt.android-7.zip',
				zstdFile: 'bootstrap-aarch64-2026.11.15-r1+apt.android-7.zip.zst',
			},
		}),
	)
	// pack-bootstrap.mjs 读锁就是为了回填这两个字段，这里不能拦。
	assert.doesNotThrow(() => readLock(repoRoot))
})

test('verifyAssets 通过并返回解包/拷贝要用的路径', (t) => {
	const { assetsDir, lock } = makeAssets(t)
	const result = verifyAssets({ assetsDir, lock })
	assert.equal(result.debs.length, 1)
	assert.ok(result.piPath.endsWith('pi-1.4.0-node_modules.tar.zst'))
	assert.ok(result.ccusagePath.endsWith('ccusage-linux-arm64-20.1.2.tgz'))
	assert.ok(result.tzdataPath.endsWith('tzdata_2026f-0+deb13u1_all.deb'))
	assert.ok(result.meiliArtifact.endsWith('libmeilisearch.so'))
	assert.ok(result.bootstrapPath.endsWith('bootstrap/bootstrap-aarch64-2026.11.29-r1+apt.android-7.zip'))
	assert.ok(result.bootstrapZstdPath.endsWith('bootstrap/' + lock.termuxBootstrap.zstdFile))
	assert.deepEqual(result.bootstrapCheckList, ['bin/apt', 'bin/bash', 'bin/dpkg'])
})

test('verifyBootstrapZip 校验必需条目与权限位', (t) => {
	const root = workspace(t)
	const path = join(root, 'bootstrap.zip')
	writeFileSync(path, BOOTSTRAP_ZIP)
	const verified = verifyBootstrapZip({ path })
	assert.equal(verified.entries, 4)
	assert.ok(verified.executables.includes('bin/bash'))
	// 关键清单只取命令/库/证书/公钥；SYMLINKS.txt（这里是空文件）里的链接也算。
	assert.deepEqual(buildBootstrapCheckList(path), ['bin/apt', 'bin/bash', 'bin/dpkg'])
	assert.equal(readZipEntryText(readFileSync(path), 'SYMLINKS.txt').toString('utf8'), '')

	const missing = join(root, 'missing.zip')
	writeFileSync(missing, Buffer.from('not a zip'))
	assert.throws(() => readZipEntries(Buffer.from('not a zip')), /EOCD/)
})

test('parseSymlinkList 与关键清单：命令/库/证书/公钥算关键，文档不算', () => {
	const links = parseSymlinkList(
		'coreutils←bin/[\nshare/termux-keyring/x.gpg←etc/apt/trusted.gpg.d/x.gpg\nbad-line\n',
	)
	assert.deepEqual(links, [
		{ path: 'bin/[', target: 'coreutils' },
		{ path: 'etc/apt/trusted.gpg.d/x.gpg', target: 'share/termux-keyring/x.gpg' },
	])
	assert.ok(isCriticalBootstrapPath('bin/['))
	assert.ok(isCriticalBootstrapPath('lib/libzstd.so.1'))
	assert.ok(isCriticalBootstrapPath('libexec/termux/command-not-found'))
	assert.ok(isCriticalBootstrapPath('etc/tls/cert.pem'))
	assert.ok(isCriticalBootstrapPath('etc/apt/sources.list'))
	assert.ok(isCriticalBootstrapPath('share/termux-keyring/x.gpg'))
	assert.ok(!isCriticalBootstrapPath('share/doc/x'))
	assert.ok(!isCriticalBootstrapPath('etc/profile'))
})

test('verifyAssets 一次列出全部问题（缺件、sha256 不符、缺 build-info）', (t) => {
	const { assetsDir, lock } = makeAssets(t)
	rmSync(join(assetsDir, 'debs/demo_1.0_aarch64.deb'))
	rmSync(join(assetsDir, 'meilisearch/v1.56.1/build-info.json'))
	rmSync(join(assetsDir, 'ccusage/ccusage-linux-arm64-20.1.2.tgz'))
	rmSync(join(assetsDir, 'tzdata/tzdata_2026f-0+deb13u1_all.deb'))
	write(join(assetsDir, 'pi/pi-1.4.0-node_modules.tar.zst'), 'tampered-longer', 0o644)
	assert.throws(
		() => verifyAssets({ assetsDir, lock }),
		(error) => {
			assert.ok(error instanceof RuntimeBuildError)
			assert.match(error.message, /缺少 deb/)
			assert.match(error.message, /缺少 meilisearch\/v1\.56\.1\/build-info\.json/)
			assert.match(error.message, /缺少 ccusage 归档/)
			assert.match(error.message, /缺少 tzdata 包/)
			assert.match(error.message, /Pi 归档大小不符/)
			assert.match(error.message, /cloud139 sync/)
			return true
		},
	)
})

test('verifyAssets 拒绝 lock 与安装目录不一致的 ccusage 版本', (t) => {
	const { assetsDir, lock } = makeAssets(t)
	lock.ccusage = { ...lock.ccusage, version: '20.0.0' }
	assert.throws(() => verifyAssets({ assetsDir, lock }), /ccusage 版本与安装目录不一致/)
})

test('verifyRuntime 要求随包带 IANA 时区数据', (t) => {
	const { runtimeRoot } = makeRuntime(t)
	assert.doesNotThrow(() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }))
	rmSync(join(runtimeRoot, 'usr/share/zoneinfo/Asia/Shanghai'))
	assert.throws(
		() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/缺少时区数据：usr\/share\/zoneinfo\/Asia\/Shanghai/,
	)
})

test('normalizeAssetName 把 epoch 冒号改成下划线，其余名字不变', () => {
	assert.equal(normalizeAssetName('openssl_1:3.6.5_aarch64.deb'), 'openssl_1_3.6.5_aarch64.deb')
	assert.equal(normalizeAssetName('ca-certificates_1:2026.10.20-1_all.deb'), 'ca-certificates_1_2026.10.20-1_all.deb')
	assert.equal(normalizeAssetName('abseil-cpp_20260817.0_aarch64.deb'), 'abseil-cpp_20260817.0_aarch64.deb')
})

test('parseDebFileName 还原 epoch，按包名/版本/架构切分', () => {
	assert.deepEqual(parseDebFileName('openssl_1_3.6.5_aarch64.deb'), {
		package: 'openssl',
		version: '1:3.6.5',
		arch: 'aarch64',
	})
	assert.deepEqual(parseDebFileName('libcap-ng_2_0.9.6_aarch64.deb'), {
		package: 'libcap-ng',
		version: '2:0.9.6',
		arch: 'aarch64',
	})
	assert.deepEqual(parseDebFileName('termux-licenses_2.2_all.deb'), {
		package: 'termux-licenses',
		version: '2.2',
		arch: 'all',
	})
	assert.equal(parseDebFileName('termux-licenses.deb'), null)
})

test('parseDebFileList 只取 prefix 下的相对路径', () => {
	const sample = [
		'drwxr-xr-x root/root         0 2026-01-01 00:00 ./data/data/com.termux/files/usr/bin/',
		'-rwxr-xr-x root/root   3532296 2026-01-01 00:00 ./data/data/com.termux/files/usr/bin/adb',
		'-rwxr-xr-x root/root   2441000 2026-01-01 00:00 ./data/data/com.termux/files/usr/bin/fastboot',
		'lrwxrwxrwx root/root         0 2026-01-01 00:00 ./data/data/com.termux/files/usr/bin/lpmake -> lpdump',
	].join('\n')
	const paths = parseDebFileList(sample)
	assert.deepEqual([...paths].sort(), ['bin/adb', 'bin/fastboot', 'bin/lpmake'])
})

test('copyPrefixFiles 保留可执行位，符号链接不进 assets 树', (t) => {
	const root = workspace(t)
	const prefixRoot = join(root, 'prefix')
	write(join(prefixRoot, 'bin/node'), 'node-bytes', 0o755)
	write(join(prefixRoot, 'lib/libz.so.1.3.2'), 'zlib', 0o644)
	symlinkSync('node', join(prefixRoot, 'bin/npm'))
	symlinkSync('libz.so.1.3.2', join(prefixRoot, 'lib/libz.so.1'))
	const runtimeRoot = join(root, 'runtime')
	mkdirSync(runtimeRoot, { recursive: true })
	copyPrefixFiles({ prefixRoot, runtimeRoot })
	assert.equal(statMode(join(runtimeRoot, 'usr/bin/node')), 0o755)
	assert.equal(statMode(join(runtimeRoot, 'usr/lib/libz.so.1.3.2')), 0o644)
	assert.throws(() => statMode(join(runtimeRoot, 'usr/bin/npm')), /ENOENT/)
})

test('materializePrefixLinks 物化链接并把 Termux 绝对前缀改成相对路径', (t) => {
	const root = workspace(t)
	const prefixRoot = join(root, 'prefix')
	const runtimeRoot = join(root, 'runtime')
	write(join(prefixRoot, 'bin/coreutils'), 'coreutils', 0o755)
	write(join(runtimeRoot, 'usr/bin/coreutils'), 'coreutils', 0o755)
	symlinkSync('coreutils', join(prefixRoot, 'bin/env'))
	symlinkSync('/data/data/com.termux/files/usr/bin/coreutils', join(prefixRoot, 'bin/absolute'))
	symlinkSync('/system/bin/sh', join(prefixRoot, 'bin/sh'))
	symlinkSync('missing-target', join(prefixRoot, 'bin/dangling'))

	const created = materializePrefixLinks({ prefixRoot, runtimeRoot })

	assert.equal(created, 3)
	// 相对链接原样保留。
	assert.equal(readlinkSync(join(runtimeRoot, 'usr/bin/env')), 'coreutils')
	// 写死 Termux 假前缀的绝对目标改成从链接所在目录出发的相对路径。
	assert.equal(readlinkSync(join(runtimeRoot, 'usr/bin/absolute')), 'coreutils')
	// prefix 外的系统路径原样保留。
	assert.equal(readlinkSync(join(runtimeRoot, 'usr/bin/sh')), '/system/bin/sh')
	// 目标被裁剪的链接跳过，不能进 tar。
	assert.equal(existsSync(join(runtimeRoot, 'usr/bin/dangling')), false)
})

test('copyPrefixFiles 跳过开发文件（include、cmake、pkgconfig、*.a/*.h）', (t) => {
	const root = workspace(t)
	const prefixRoot = join(root, 'prefix')
	write(join(prefixRoot, 'bin/node'), 'node', 0o755)
	write(join(prefixRoot, 'lib/libz.so.1.3.2'), 'zlib', 0o644)
	write(join(prefixRoot, 'lib/cmake/OpenSSL/OpenSSLConfig.cmake'), 'cmake')
	write(join(prefixRoot, 'lib/pkgconfig/openssl.pc'), 'pc')
	write(join(prefixRoot, 'lib/libsodium.a'), 'static')
	write(join(prefixRoot, 'lib/bash/loadables.h'), 'header')
	write(join(prefixRoot, 'include/openssl/ssl.h'), 'header')
	const runtimeRoot = join(root, 'runtime')
	mkdirSync(runtimeRoot, { recursive: true })
	copyPrefixFiles({ prefixRoot, runtimeRoot })
	assert.ok(existsSync(join(runtimeRoot, 'usr/bin/node')))
	assert.ok(existsSync(join(runtimeRoot, 'usr/lib/libz.so.1.3.2')))
	for (const path of [
		'usr/lib/cmake/OpenSSL/OpenSSLConfig.cmake',
		'usr/lib/pkgconfig/openssl.pc',
		'usr/lib/libsodium.a',
		'usr/lib/bash/loadables.h',
		'usr/include/openssl/ssl.h',
	]) {
		assert.equal(existsSync(join(runtimeRoot, path)), false, path)
	}
})

test('copyPrefixFiles 跳过 git 服务端/遗留工具、AVIF/AV1、cairo/fontconfig/X11，保留客户端依赖', (t) => {
	const root = workspace(t)
	const prefixRoot = join(root, 'prefix')
	for (const path of [
		'bin/git',
		'bin/git-shell',
		'bin/avifenc',
		'bin/avifdec',
		'libexec/git-core/git-remote-http',
		'libexec/git-core/git-daemon',
		'libexec/git-core/git-http-backend',
		'lib/libavif.so',
		'lib/libaom.so',
		'lib/libcairo.so.2',
		'lib/libfontconfig.so',
		'lib/libX11.so',
		'lib/libpixman-1.so',
		'lib/libxcb-render.so',
		'lib/libharfbuzz-cairo.so',
		'lib/libxcb.so',
		'lib/libharfbuzz.so',
		'lib/libfreetype.so',
		'lib/libjpeg.so.8.3.2',
		'share/gitweb/gitweb.cgi',
		'share/perl5/Git.pm',
		'share/X11/XErrorDB',
		'share/fonts/TTF/DejaVuSans.ttf',
		'etc/fonts/fonts.conf',
		'lib/cairo/libcairo-trace.so',
	]) {
		write(join(prefixRoot, path), path)
	}
	const runtimeRoot = join(root, 'runtime')
	mkdirSync(runtimeRoot, { recursive: true })
	copyPrefixFiles({ prefixRoot, runtimeRoot })
	for (const path of [
		'usr/bin/git',
		'usr/libexec/git-core/git-remote-http',
		'usr/lib/libxcb.so',
		'usr/lib/libharfbuzz.so',
		'usr/lib/libfreetype.so',
		'usr/lib/libjpeg.so.8.3.2',
	]) {
		assert.ok(existsSync(join(runtimeRoot, path)), path)
	}
	for (const path of [
		'usr/bin/git-shell',
		'usr/bin/avifenc',
		'usr/bin/avifdec',
		'usr/libexec/git-core/git-daemon',
		'usr/libexec/git-core/git-http-backend',
		'usr/lib/libavif.so',
		'usr/lib/libaom.so',
		'usr/lib/libcairo.so.2',
		'usr/lib/libfontconfig.so',
		'usr/lib/libX11.so',
		'usr/lib/libpixman-1.so',
		'usr/lib/libxcb-render.so',
		'usr/lib/libharfbuzz-cairo.so',
		'usr/share/gitweb/gitweb.cgi',
		'usr/share/perl5/Git.pm',
		'usr/share/X11/XErrorDB',
		'usr/share/fonts/TTF/DejaVuSans.ttf',
		'usr/etc/fonts/fonts.conf',
		'usr/lib/cairo/libcairo-trace.so',
	]) {
		assert.equal(existsSync(join(runtimeRoot, path)), false, path)
	}
})

test('prunePiRuntime 删调试/文档文件，保留 docs 的 md 与 LICENSE', (t) => {
	const root = workspace(t)
	const runtimeRoot = join(root, 'runtime')
	const pi = join(runtimeRoot, 'pi/node_modules/@earendil-works/pi-coding-agent')
	for (const path of [
		'dist/bundle/cli.js',
		'dist/bundle/cli.js.map',
		'dist/core/extensions/types.d.ts',
		'dist/core/extensions/types.d.mts',
		'dist/core/extensions/types.d.cts',
		'CHANGELOG.md',
		'LICENSE',
		'docs/extensions.md',
		'docs/images/exy.png',
	]) {
		write(join(pi, path), path)
	}
	assert.equal(prunePiRuntime({ runtimeRoot }), 6)
	assert.ok(existsSync(join(pi, 'dist/bundle/cli.js')))
	assert.ok(existsSync(join(pi, 'LICENSE')))
	assert.ok(existsSync(join(pi, 'docs/extensions.md')))
	for (const path of [
		'dist/bundle/cli.js.map',
		'dist/core/extensions/types.d.ts',
		'dist/core/extensions/types.d.mts',
		'dist/core/extensions/types.d.cts',
		'CHANGELOG.md',
		'docs/images/exy.png',
	]) {
		assert.equal(existsSync(join(pi, path)), false, path)
	}
})

test('installScreen 装命令：usr/bin/screen 可执行，模块落在 usr/lib/screen', (t) => {
	const { runtimeRoot } = makeRuntime(t)
	installScreen({ runtimeRoot })
	const launcher = join(runtimeRoot, 'usr/bin/screen')
	assert.ok(existsSync(launcher), '缺少 usr/bin/screen')
	assert.equal(statMode(launcher), 0o755, 'usr/bin/screen 必须是 0755')
	assert.ok(readdirSync(join(runtimeRoot, 'usr/lib/screen')).includes('screen.mjs'), 'usr/lib/screen 下缺 screen.mjs')
	// 入口脚本原样复制仓库里的那份，不是另写一份
	const source = new URL('./android-runtime/screen/screen', import.meta.url)
	assert.equal(readFileSync(launcher, 'utf8'), readFileSync(source, 'utf8'))
})

test('verifyRuntime 拦下缺失的迁移目录、可执行位不一致与断链', (t) => {
	const missingDrizzle = makeRuntime(t, (root) => {
		rmSync(join(root, 'server/drizzle'), { recursive: true, force: true })
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot: missingDrizzle.runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/server\/drizzle 不存在/,
	)

	const badMode = makeRuntime(t, (root) => {
		chmodSync(join(root, 'usr/bin/bun'), 0o644)
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot: badMode.runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/文件不可执行：usr\/bin\/bun/,
	)

	const brokenLink = makeRuntime(t, (root) => {
		rmSync(join(root, 'pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot: brokenLink.runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/符号链接目标不存在：usr\/bin\/pi/,
	)
})

test('verifyRuntime 支持链式解析：链接指向的目录本身也是软链', (t) => {
	const { runtimeRoot } = makeRuntime(t, (root) => {
		write(join(root, 'usr/lib/icu/78.3/Makefile.inc'), 'inc')
		symlinkSync('78.3', join(root, 'usr/lib/icu/current'))
		symlinkSync('current/Makefile.inc', join(root, 'usr/lib/icu/Makefile.inc'))
	})
	assert.doesNotThrow(() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }))
})

test('verifyPrebuilt 校验预编译产物的 sha256', (t) => {
	const root = workspace(t)
	write(join(root, 'libtermux-exec-direct-ld-preload.so'), 'shim-bytes')
	write(join(root, 'linux-run'), 'linux-run-byte')
	const lock = {
		prebuilt: {
			files: [
				{ file: 'libtermux-exec-direct-ld-preload.so', size: 10, sha256: sha256File(join(root, 'libtermux-exec-direct-ld-preload.so')) },
				{ file: 'linux-run', size: 14, sha256: sha256File(join(root, 'linux-run')) },
			],
		},
	}
	assert.equal(verifyPrebuilt({ lock, dir: root }).length, 2)
	// 保持大小不变、只改内容：必须由 sha256 拦住。
	write(join(root, 'linux-run'), 'tampered-byte!')
	assert.throws(() => verifyPrebuilt({ lock, dir: root }), /sha256 不符：linux-run/)
})

test('verifyRuntime 拦下未打补丁的 termux-exec shim', (t) => {
	const { runtimeRoot } = makeRuntime(t, (root) => {
		write(join(root, 'usr/lib/libtermux-exec-direct-ld-preload.so'), 'stock')
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/shim 不是补丁版本/,
	)
})

test('verifyRuntime 拦下缺失的 linux-run', (t) => {
	const { runtimeRoot } = makeRuntime(t, (root) => {
		rmSync(join(root, 'usr/bin/linux-run'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/缺少可执行文件：usr\/bin\/linux-run/,
	)
})

test('verifyRuntime 拦下运行树里的断链', (t) => {
	const { runtimeRoot } = makeRuntime(t, (root) => {
		symlinkSync('../share/doc/attr/copyright', join(root, 'usr/bin/doc-link'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/符号链接目标不存在：usr\/bin\/doc-link/,
	)
})

test('verifyRuntime 要求 Pi 入口是软链', (t) => {
	const { runtimeRoot } = makeRuntime(t, (root) => {
		rmSync(join(root, 'usr/bin/pi'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/usr\/bin\/pi 不是软链/,
	)
})

test('verifyRuntime 要求 Pi 入口软链指向 cli.js', (t) => {
	const { runtimeRoot } = makeRuntime(t, (root) => {
		rmSync(join(root, 'usr/bin/pi'))
		symlinkSync('../bin/node', join(root, 'usr/bin/pi'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/Pi 入口软链没有指向 cli\.js/,
	)
})

test('verifyRuntime 通过：迁移齐全、可执行位一致、链接可解析', (t) => {
	const { runtimeRoot } = makeRuntime(t, () => {})
	assert.doesNotThrow(() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }))
})

test('verifyRuntime 要求 :database 的 bundle、资源与种子齐全', (t) => {
	const missingSeed = makeRuntime(t, (root) => {
		rmSync(join(root, 'db/seed.zip'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot: missingSeed.runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/缺少运行时文件：db\/seed\.zip/,
	)

	// 坏包：zip 在、但缺 global/pg_control —— 构建期就要拦住，不能等设备首启。
	const brokenSeed = makeRuntime(t, (root) => {
		const stage = join(root, 'broken-seed')
		mkdirSync(stage, { recursive: true })
		writeFileSync(join(stage, 'PG_VERSION'), '18\n')
		// zip 是「更新归档」语义：不先删会把 fixture 里已有的 pg_control 留在包里。
		rmSync(join(root, 'db/seed.zip'))
		spawnSync('zip', ['-q', '-r', join(root, 'db/seed.zip'), '.'], { cwd: stage })
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot: brokenSeed.runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/global\/pg_control 缺失或过小/,
	)

	const missingBundle = makeRuntime(t, (root) => {
		rmSync(join(root, 'db/pglite-server.js'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot: missingBundle.runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/缺少运行时文件：db\/pglite-server\.js/,
	)
})

test('verifyRuntime 要求保留 pg_dump 与 psql', (t) => {
	const { runtimeRoot } = makeRuntime(t, (root) => {
		rmSync(join(root, 'usr/bin/pg_dump'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/缺少可执行文件：usr\/bin\/pg_dump/,
	)
})

test('verifyRuntime 拦下缺失的内置技能文件', (t) => {
	const { runtimeRoot } = makeRuntime(t, (root) => {
		rmSync(join(root, 'skills/android-device-control/references/device-control.md'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/缺少内置技能文件：skills\/android-device-control\/references\/device-control.md/,
	)
})

test('verifyRuntime 拦下缺失的安装参考文档', (t) => {
	const { runtimeRoot } = makeRuntime(t, (root) => {
		rmSync(join(root, 'skills/android-device-control/references/install.md'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/缺少内置技能文件：skills\/android-device-control\/references\/install.md/,
	)
})

test('verifyRuntime 拦下缺失的中文输入脚本', (t) => {
	const { runtimeRoot } = makeRuntime(t, (root) => {
		rmSync(join(root, 'skills/android-device-control/scripts/type-text.sh'))
	})
	assert.throws(
		() => verifyRuntime({ runtimeRoot, lock: EMPTY_VISION_LOCK }),
		/缺少内置技能文件：skills\/android-device-control\/scripts\/type-text.sh/,
	)
})

function statMode(path) {
	return statSync(path).mode & 0o777
}

/** 造一个满足 REQUIRED_EXECUTABLES 与清单约定的最小 runtime 树。 */
function makeRuntime(t, mutate) {
	const root = workspace(t)
	const runtimeRoot = join(root, 'runtime')
	for (const path of [
		'usr/bin/node',
		'usr/bin/bun',
		'usr/bin/adb',
		'usr/bin/ccusage',
		'usr/bin/vision',
		'usr/bin/ssh',
		'usr/bin/gh',
		'usr/bin/dig',
		'usr/bin/python3.14',
		'usr/bin/pip',
		'usr/bin/browser',
		'usr/bin/screen',
		'usr/lib/node_modules/npm/bin/npm-cli.js',
		'pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
		'usr/bin/linux-run',
		// 备份导出/恢复用的二进制：只删「起 postgres 服务端」的路径，这两个保留。
		'usr/bin/pg_dump',
		'usr/bin/psql',
		'usr/bin/proot',
		'usr/bin/vision',
		'usr/bin/coreutils',
		'usr/libexec/proot/loader',
	]) {
		write(join(runtimeRoot, path), path, 0o755)
	}
	// 兼容层资产：最小 glibc 运行库、补丁版 shim、libtalloc。
	write(join(runtimeRoot, 'usr/lib/bee-sysroot/usr/lib/ld-linux-aarch64.so.1'), 'loader')
	write(join(runtimeRoot, 'usr/lib/bee-sysroot/usr/lib/ld-musl-aarch64.so.1'), 'musl-loader')
	write(join(runtimeRoot, 'usr/lib/bee-node-linux-shim.cjs'), "Object.defineProperty(process, 'platform', { value: 'linux' })")
	write(join(runtimeRoot, 'usr/lib/bee-sysroot/usr/lib/aarch64-linux-gnu/libc.so.6'), 'libc')
	write(join(runtimeRoot, 'usr/lib/bee-sysroot/etc/nsswitch.conf'), 'hosts: files dns\n')
	write(join(runtimeRoot, 'usr/lib/bee-sysroot/etc/ssl/certs/ca-certificates.crt'), 'ca')
	write(join(runtimeRoot, 'usr/lib/bee-sysroot/usr/lib/ssl/cert.pem'), 'ca')
	write(join(runtimeRoot, 'usr/lib/bee-sysroot/usr/bin/bee-selfcheck'), 'selfcheck', 0o755)
	// 搜索是共享库（不是可执行文件），由 :search 进程 System.load。
	write(join(runtimeRoot, 'usr/lib/libmeilisearch.so'), 'meili-shared-lib', 0o644)
	// Bun 运行时与 ART 宿主：daemon 在 :daemon 进程里 System.load / dlopen 的两个共享库。
	write(join(runtimeRoot, 'usr/lib/libbun.so'), 'bun-runtime', 0o644)
	write(join(runtimeRoot, 'usr/lib/libbunhost.so'), 'bun-host', 0o644)
	write(join(runtimeRoot, 'usr/lib/libtermux-exec-direct-ld-preload.so'), 'bee-exec patched')
	write(join(runtimeRoot, 'usr/lib/libtalloc.so.2'), 'talloc')
	write(join(runtimeRoot, 'skills/android-runtime/SKILL.md'), '---\nname: android-runtime\n---\n')
	write(join(runtimeRoot, 'skills/android-browser/SKILL.md'), '---\nname: android-browser\n---\n')
	write(join(runtimeRoot, 'usr/lib/libc++_shared.so'), 'lib')
	write(join(runtimeRoot, 'usr/share/zoneinfo/UTC'), 'TZif')
	write(join(runtimeRoot, 'usr/share/zoneinfo/Asia/Shanghai'), 'TZif')
	write(join(runtimeRoot, 'daemon/index.js'), 'daemon')
	write(join(runtimeRoot, 'server/drizzle/0014_brave_legion.sql'), '-- sql')
	// :database 的 bundle、wasm/data 资源与构建期种子（任务 45637）。
	write(join(runtimeRoot, 'db/pglite-server.js'), 'bundle')
	write(join(runtimeRoot, 'db/pglite.wasm'), 'wasm')
	write(join(runtimeRoot, 'db/pglite.data'), 'data')
	write(join(runtimeRoot, 'db/initdb.wasm'), 'wasm')
	// 种子是单个 zip：带目录条目（空目录也必须在），首启由 :server 解包。
	const seedStage = join(root, 'seed-stage')
	mkdirSync(join(seedStage, 'pg_wal', 'archive_status'), { recursive: true })
	write(join(seedStage, 'PG_VERSION'), '18\n')
	write(join(seedStage, 'global/pg_control'), 'x'.repeat(8192))
	spawnSync('zip', ['-q', '-r', join(runtimeRoot, 'db/seed.zip'), '.'], { cwd: seedStage })
	write(join(runtimeRoot, 'skills/android-device-control/SKILL.md'), '---\nname: android-device-control\n---\n')
	write(join(runtimeRoot, 'skills/android-device-control/references/device-control.md'), '# 设备控制\n')
	write(join(runtimeRoot, 'skills/android-device-control/scripts/adb-device.sh'), '#!/bin/sh\nexit 1\n')
	write(join(runtimeRoot, 'skills/android-device-control/scripts/type-text.sh'), '#!/bin/sh\nexit 1\n')
	write(join(runtimeRoot, 'skills/android-device-control/references/install.md'), '# 安装 APK\n')
	write(join(runtimeRoot, 'skills/android-dev/SKILL.md'), '---\nname: android-dev\n---\n')
	write(join(runtimeRoot, 'skills/android-dev/scripts/env.sh'), '#!/system/bin/sh\n', 0o755)
	write(join(runtimeRoot, 'skills/android-dev/scripts/build-native-apk.sh'), '#!/system/bin/sh\n', 0o755)
	write(join(runtimeRoot, 'skills/android-dev/scripts/build-capacitor-apk.sh'), '#!/system/bin/sh\n', 0o755)
	write(join(runtimeRoot, 'skills/rust-dev/SKILL.md'), '---\nname: rust-dev\n---\n')
	write(join(runtimeRoot, 'skills/go-dev/SKILL.md'), '---\nname: go-dev\n---\n')
	// 运行树里的链接就是真链：安装器不再从清单重建。
	for (const [link, target] of [
		['usr/bin/bunx', 'bun'],
		['usr/bin/pi', '../../pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'],
		['usr/bin/python3', 'python3.14'],
		['usr/bin/env', 'coreutils'],
		['usr/bin/npm', '../lib/node_modules/npm/bin/npm-cli.js'],
	]) {
		symlinkSync(target, join(runtimeRoot, link))
	}
	mutate?.(runtimeRoot)
	return { root, runtimeRoot }
}

/** 用 dpkg-deb 打一个最小的 deb，用来验证 extractSysroot 的落盘规则。 */
function makeDeb(root, name, files) {
	const source = join(root, name + '-src')
	for (const [relative, content] of Object.entries(files)) {
		const target = join(source, relative)
		mkdirSync(join(target, '..'), { recursive: true })
		writeFileSync(target, content)
	}
	mkdirSync(join(source, 'DEBIAN'), { recursive: true })
	writeFileSync(join(source, 'DEBIAN/control'), `Package: ${name}\nVersion: 1\nArchitecture: arm64\nMaintainer: t <t@t>\nDescription: t\n`)
	const out = join(root, name + '.deb')
	execFileSync('dpkg-deb', ['--build', source, out])
	return { path: out, sha256: sha256File(out) }
}

test('extractSysroot 把 musl 的 loader 落成真实文件（不建链接、不依赖 libc.musl-*）', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'android-runtime-sysroot-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const glibc = makeDeb(root, 'glibc', {
		'usr/lib/aarch64-linux-gnu/libc.so.6': 'glibc-libc',
		'usr/lib/ld-linux-aarch64.so.1': 'glibc-loader',
		'usr/bin/getent': 'getent',
	})
	// Debian 的 musl 包：真实文件是 aarch64-linux-musl/libc.so，ld-musl-aarch64.so.1 是软链。
	const musl = makeDeb(root, 'musl', {
		'usr/lib/aarch64-linux-musl/libc.so': 'musl-libc',
	})
	const muslLink = makeDeb(root, 'musl-link', {})
	// dpkg-deb 不保留外部软链，这里直接造出与 Debian 一致的链接布局再打包。
	rmSync(join(root, 'musl-link-src'), { recursive: true, force: true })
	mkdirSync(join(root, 'musl-link-src/usr/lib'), { recursive: true })
	mkdirSync(join(root, 'musl-link-src/DEBIAN'), { recursive: true })
	writeFileSync(join(root, 'musl-link-src/DEBIAN/control'), 'Package: musl-link\nVersion: 1\nArchitecture: arm64\nMaintainer: t <t@t>\nDescription: t\n')
	symlinkSync('aarch64-linux-musl/libc.so', join(root, 'musl-link-src/usr/lib/ld-musl-aarch64.so.1'))
	execFileSync('dpkg-deb', ['--build', join(root, 'musl-link-src'), join(root, 'musl-link.deb')])
	void muslLink

	const ca = makeDeb(root, 'ca-certificates', {
		'data/data/com.termux/files/usr/etc/tls/cert.pem': 'ca-bundle',
	})
	const tree = extractSysroot({
		debs: [
			{ path: glibc.path, sha256: glibc.sha256 },
			{ path: musl.path, sha256: musl.sha256 },
			{ path: join(root, 'musl-link.deb'), sha256: sha256File(join(root, 'musl-link.deb')) },
		],
		caCert: { path: ca.path, sha256: ca.sha256 },
		cacheRoot: join(root, 'cache'),
	})
	const loader = join(tree, 'usr/lib/ld-musl-aarch64.so.1')
	assert.ok(existsSync(loader), '缺少 musl loader')
	assert.ok(!statSync(loader).isSymbolicLink(), 'musl loader 必须是真实文件（APK assets 不保存链接）')
	// 真实文件来自 aarch64-linux-musl/libc.so
	assert.equal(statSync(loader).size, 'musl-libc'.length)
	assert.ok(existsSync(join(tree, 'usr/lib/ld-linux-aarch64.so.1')))
	assert.ok(existsSync(join(tree, 'usr/lib/aarch64-linux-gnu/libc.so.6')))
	assert.ok(!existsSync(join(tree, 'lib/libc.musl-aarch64.so.1')))
	// CA 两处默认路径都要有（curl / Debian OpenSSL）。
	assert.equal(readFileSync(join(tree, 'etc/ssl/certs/ca-certificates.crt'), 'utf8'), 'ca-bundle')
	assert.equal(readFileSync(join(tree, 'usr/lib/ssl/cert.pem'), 'utf8'), 'ca-bundle')
})

test('verifyRuntime 校验 vision 模型：缺失或大小不符都失败', (t) => {
	const { runtimeRoot } = makeRuntime(t)
	const lock = { vision: { models: [{ file: 'det.onnx', size: 3 }] } }
	assert.throws(() => verifyRuntime({ runtimeRoot, lock }), /缺少模型：usr\/share\/vision\/models\/det\.onnx/)
	write(join(runtimeRoot, 'usr/share/vision/models/det.onnx'), 'abc')
	assert.doesNotThrow(() => verifyRuntime({ runtimeRoot, lock }))
	write(join(runtimeRoot, 'usr/share/vision/models/det.onnx'), 'abcd')
	assert.throws(() => verifyRuntime({ runtimeRoot, lock }), /模型大小不符：det\.onnx/)
})

test('sysroot 缓存键包含仓库内模板内容', () => {
	const templates = mkdtempSync(join(tmpdir(), 'sysroot-templates-'))
	try {
		for (const name of ['nsswitch.conf', 'hosts', 'passwd', 'group']) {
			writeFileSync(join(templates, name), name + '-v1')
		}
		const debs = [{ sha256: 'aaaa' }]
		const before = sysrootCacheKey(debs, templates)
		// 同一份输入键要稳定，否则每次构建都会重新解包。
		assert.equal(sysrootCacheKey(debs, templates), before)
		// 只改模板、不改 deb：必须换键，不能复用旧模板。
		writeFileSync(join(templates, 'hosts'), 'hosts-v2')
		assert.notEqual(sysrootCacheKey(debs, templates), before)
	} finally {
		rmSync(templates, { recursive: true, force: true })
	}
})

test('同一份缓存两个进程同时冷启动不会互相删目录', async () => {
	const cacheRoot = mkdtempSync(join(tmpdir(), 'cache-race-'))
	const moduleUrl = new URL('./android-runtime/build.mjs', import.meta.url).href
	// 子进程里 populate 故意停留 300ms，让两个进程都进入“解包中”，落在真实并发窗口里。
	const script = `
import { materializeCache } from ${JSON.stringify(moduleUrl)}
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [cacheRoot, payload] = process.argv.slice(1)
const root = materializeCache({
  cacheRoot,
  kind: 'prefix',
  key: 'same-key',
  populate: (staging) => {
    writeFileSync(join(staging, 'payload.txt'), payload)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
  },
})
process.stdout.write('RESULT:' + root + '\\n')
`
	const runChild = (payload) =>
		new Promise((resolve, reject) => {
			const child = spawn(
				process.execPath,
				['--input-type=module', '-e', script, cacheRoot, payload],
				{ stdio: ['ignore', 'pipe', 'pipe'] },
			)
			let stdout = ''
			let stderr = ''
			child.stdout.on('data', (chunk) => {
				stdout += chunk
			})
			child.stderr.on('data', (chunk) => {
				stderr += chunk
			})
			child.once('error', reject)
			child.once('exit', (code) =>
				code === 0 ? resolve(stdout) : reject(new Error('child failed: ' + stderr)),
			)
		})
	try {
		const outputs = await Promise.all([runChild('one'), runChild('two')])
		const [first, second] = outputs.map((stdout) => /RESULT:(.*)/.exec(stdout)?.[1])
		assert.ok(first && second)
		assert.equal(first, second)
		assert.ok(existsSync(join(first, '.complete')))
		// 落地的内容必须是完整的一份，而不是两边交错写出来的。
		assert.ok(['one', 'two'].includes(readFileSync(join(first, 'payload.txt'), 'utf8')))
		const leaked = readdirSync(join(cacheRoot, 'prefix')).filter((name) => name.startsWith('.tmp-'))
		assert.deepEqual(leaked, [])
	} finally {
		rmSync(cacheRoot, { recursive: true, force: true })
	}
})

test('prefix 缓存发布前补链，发布后不再被修改', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'android-runtime-prefix-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const deb = makeDeb(root, 'netcat', {
		'data/data/com.termux/files/usr/bin/netcat-openbsd': 'nc',
	})
	const cacheRoot = join(root, 'cache')
	const debs = [{ path: deb.path, sha256: deb.sha256 }]
	const first = extractPrefix({ debs, cacheRoot })
	const link = join(first, 'bin/nc')
	assert.ok(existsSync(link), '补链必须在缓存里')
	assert.ok(lstatSync(link).isSymbolicLink())
	const before = statSync(link).mtimeMs
	// 再次进入：复用同一份已发布缓存，不修改它（两个构建同时补链会 EEXIST）。
	const second = extractPrefix({ debs, cacheRoot })
	assert.equal(second, first)
	assert.equal(statSync(link).mtimeMs, before)
})

test('prefix 缓存两个进程同时冷启动：都成功、只发布一份、补链完整', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'android-runtime-prefix-race-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const deb = makeDeb(root, 'netcat', {
		'data/data/com.termux/files/usr/bin/netcat-openbsd': 'nc',
	})
	const cacheRoot = join(root, 'cache')
	const moduleUrl = new URL('./android-runtime/build.mjs', import.meta.url).href
	const script = `
import { extractPrefix } from ${JSON.stringify(moduleUrl)}
const [cacheRoot, debPath, sha] = process.argv.slice(1)
const prefix = extractPrefix({ debs: [{ path: debPath, sha256: sha }], cacheRoot })
process.stdout.write('RESULT:' + prefix + '\\n')
`
	const runChild = () =>
		new Promise((resolve, reject) => {
			const child = spawn(process.execPath, ['--input-type=module', '-e', script, cacheRoot, deb.path, deb.sha256], {
				stdio: ['ignore', 'pipe', 'pipe'],
			})
			let stdout = ''
			let stderr = ''
			child.stdout.on('data', (chunk) => {
				stdout += chunk
			})
			child.stderr.on('data', (chunk) => {
				stderr += chunk
			})
			child.once('error', reject)
			child.once('exit', (code) => (code === 0 ? resolve(stdout) : reject(new Error('child failed: ' + stderr))))
		})
	const results = await Promise.all([runChild(), runChild()])
	const [a, b] = results.map((stdout) => /RESULT:(.*)/.exec(stdout)?.[1])
	assert.ok(a && b)
	assert.equal(a, b)
	assert.ok(existsSync(join(a, 'bin/nc')))
	const leftovers = readdirSync(join(cacheRoot, 'prefix')).filter(
		(name) => name.startsWith('.tmp-') || name.startsWith('.stale-'),
	)
	assert.deepEqual(leftovers, [])
})


test('同键 prefix 已发布后不会被删，发布时 nc 已可用', (t) => {
	const root = mkdtempSync(join(tmpdir(), 'android-runtime-prefix-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const deb = makeDeb(root, 'netcat-openbsd', {
		'data/data/com.termux/files/usr/bin/netcat-openbsd': 'netcat',
	})
	const moduleUrl = new URL('./android-runtime/build.mjs', import.meta.url).href
	execFileSync(process.execPath, ['--input-type=module', '-e', `
		import assert from 'node:assert/strict'
		import fs from 'node:fs'
		import { syncBuiltinESMExports } from 'node:module'
		import { join } from 'node:path'
		const options = ${JSON.stringify({ cacheRoot: join(root, 'cache'), debs: [deb] })}
		const exists = fs.existsSync
		const rename = fs.renameSync
		const publishedWithLink = []
		fs.renameSync = (from, to) => {
			rename(from, to)
			publishedWithLink.push(exists(join(to, 'data/data/com.termux/files/usr/bin/nc')))
		}
		fs.existsSync = (path) => {
			const seen = exists(path)
			if (!seen && path.endsWith('/.complete')) {
				// 第二轮在第一轮检查 .complete 之后抢先发布同一个键。
				fs.existsSync = exists
				syncBuiltinESMExports()
				fs.writeFileSync(join(extractPrefix(options), 'published'), 'B')
			}
			return seen
		}
		syncBuiltinESMExports()
		const { extractPrefix } = await import(${JSON.stringify(moduleUrl)})
		const prefix = extractPrefix(options)
		assert.deepEqual(publishedWithLink, [true])
		assert.equal(fs.readFileSync(join(prefix, 'published'), 'utf8'), 'B')
	`])
})

test('packRuntimeAssets 打成一个 tar.zst：目录、链接、隐藏文件都在，清单不再出现', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'bee-android-pack-test-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const assets = join(dir, 'assets')
	const runtime = join(assets, 'runtime')
	mkdirSync(join(runtime, 'usr/bin'), { recursive: true })
	mkdirSync(join(runtime, 'usr/share/empty'), { recursive: true })
	writeFileSync(join(assets, 'termux-bootstrap.zip'), 'bootstrap unchanged')
	writeFileSync(join(assets, 'termux-bootstrap.zip.zst'), 'bootstrap zstd')
	writeFileSync(join(runtime, 'usr/bin/node'), 'critical binary')
	chmodSync(join(runtime, 'usr/bin/node'), 0o755)
	writeFileSync(join(runtime, 'usr/bin/env'), 'env-wrapper')
	symlinkSync('node', join(runtime, 'usr/bin/node-link'))
	writeFileSync(join(runtime, '.hidden.json'), 'dot-file')
	writeFileSync(join(runtime, 'integrity.json'), JSON.stringify({
		version: 1,
		files: [{ path: 'usr/bin/node', size: 15, sha256: 'x' }],
		links: [],
	}))

	packRuntimeAssets(runtime)

	assert.equal(readFileSync(join(assets, 'termux-bootstrap.zip'), 'utf8'), 'bootstrap unchanged')
	// 运行树被收进一个归档；assets/runtime 里只留 integrity.json。
	assert.equal(existsSync(join(runtime, 'usr/bin/node')), false)
	assert.equal(existsSync(join(runtime, 'manifest.txt')), false)
	assert.ok(existsSync(join(runtime, 'integrity.json')))
	const archive = join(assets, 'runtime.tar.zst')
	assert.ok(existsSync(archive))

	const listing = execFileSync('bash', ['-o', 'pipefail', '-c', 'zstd -dc "$1" | tar -tf -', 'list', archive], {
		encoding: 'utf8',
	})
	assert.ok(listing.includes('./usr/bin/node'))
	assert.ok(listing.includes('./usr/bin/node-link'))
	assert.ok(listing.includes('./usr/share/empty/'))
	assert.ok(listing.includes('./.hidden.json'))

	const details = execFileSync('bash', ['-o', 'pipefail', '-c', 'zstd -dc "$1" | tar -tvf -', 'list', archive], {
		encoding: 'utf8',
		env: { ...process.env, LC_ALL: 'C' },
	})
	assert.match(details, /^l.*usr\/bin\/node-link -> node$/m)
	assert.match(details, /^d.*usr\/share\/empty\/$/m)

	const apk = join(dir, 'fixture.apk')
	execFileSync('zip', ['-qr0', apk, 'assets'], { cwd: dir })
	assert.deepEqual(checkApkRuntimeAssets(apk), { checked: 1, missing: [] })
	execFileSync('zip', ['-qd', apk, 'assets/runtime.tar.zst'])
	assert.deepEqual(checkApkRuntimeAssets(apk), { checked: 0, missing: ['assets/runtime.tar.zst'] })
})

test('verifyPackedArchive 拦下与运行树不一致的归档', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'bee-android-tar-guard-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const runtime = join(dir, 'runtime')
	mkdirSync(join(runtime, 'usr/bin'), { recursive: true })
	writeFileSync(join(runtime, 'usr/bin/node'), 'node')
	const tarPath = join(dir, 'bad.tar')
	execFileSync('tar', ['-cf', tarPath, '-C', runtime, '.'])
	rmSync(join(runtime, 'usr/bin/node'))
	writeFileSync(join(runtime, 'usr/bin/extra'), 'extra')
	assert.throws(() => verifyPackedArchive({ runtimeRoot: runtime, tarPath }), /归档多 1 个条目：usr\/bin\/node/)
})

test('update-lock 以 lock 为准：带旧副本的缓存不会把已下线的包写回', (t) => {
	const root = workspace(t)
	const debs = join(root, 'assets/debs')
	write(join(debs, 'keep_1.0_aarch64.deb'), 'keep', 0o644)
	write(join(debs, 'other_2.0_aarch64.deb'), 'other', 0o644)
	// 旧缓存里残留的已下线包：不在 lock 里，重建时只能告警，不能进 lock。
	write(join(debs, 'retired_0.9_aarch64.deb'), 'retired', 0o644)
	const previous = [
		{ package: 'keep', version: '1.0', file: 'keep_1.0_aarch64.deb' },
		{ package: 'other', version: '2.0', file: 'other_2.0_aarch64.deb' },
	]
	const packages = parseDebs(join(root, 'assets'), previous)
	assert.deepEqual(packages.map((item) => item.package).sort(), ['keep', 'other'])
})

test('update-lock --add 升级同包时替换旧版本，--remove 换包名', (t) => {
	const root = workspace(t)
	const debs = join(root, 'assets/debs')
	write(join(debs, 'pkg_1.0_aarch64.deb'), 'old', 0o644)
	write(join(debs, 'pkg_1.1_aarch64.deb'), 'new', 0o644)
	write(join(debs, 'renamed_1.0_aarch64.deb'), 'renamed', 0o644)
	const previous = [{ package: 'pkg', version: '1.0', file: 'pkg_1.0_aarch64.deb' }]

	const upgraded = parseDebs(join(root, 'assets'), previous, ['pkg_1.1_aarch64.deb'])
	assert.deepEqual(upgraded.map((item) => item.version), ['1.1'])

	const renamed = parseDebs(
		join(root, 'assets'),
		previous,
		['renamed_1.0_aarch64.deb'],
		['pkg'],
	)
	assert.deepEqual(renamed.map((item) => item.package), ['renamed'])
})

test('update-lock 缺 lock 登记的 deb 时直接失败', (t) => {
	const root = workspace(t)
	write(join(root, 'assets/debs/keep_1.0_aarch64.deb'), 'keep', 0o644)
	assert.throws(
		() => parseDebs(join(root, 'assets'), [
			{ package: 'keep', version: '1.0', file: 'keep_1.0_aarch64.deb' },
			{ package: 'gone', version: '1.0', file: 'gone_1.0_aarch64.deb' },
		]),
		/lock 登记的 deb 不在目录里/,
	)
})


test('classifyElf 用正标记判 bionic / 外来 / 歧义 / 判不出', () => {
	const base = { interp: '', needed: [], runpath: '', hasAndroidNote: false }
	assert.equal(classifyElf({ ...base, interp: '/system/bin/linker64' }).kind, 'bionic')
	assert.equal(classifyElf({ ...base, hasAndroidNote: true }).kind, 'bionic')
	assert.equal(classifyElf({ ...base, needed: ['libc.so', 'libdl.so'] }).kind, 'bionic')
	// libicudata 这类数据 so：没有 note、没有 NEEDED，只有假前缀 RUNPATH。
	assert.equal(classifyElf({ ...base, runpath: '/data/data/com.termux/files/usr/lib' }).kind, 'bionic')
	assert.equal(classifyElf({ ...base, interp: '/lib/ld-linux-aarch64.so.1' }).kind, 'foreign')
	assert.equal(classifyElf({ ...base, needed: ['libc.so.6'] }).kind, 'foreign')
	assert.equal(classifyElf({ ...base, needed: ['libc.musl-aarch64.so.1'] }).kind, 'foreign')
	// 两边都命中：不能猜，交给调用方失败。
	const ambiguous = classifyElf({
		...base,
		interp: '/lib/ld-linux-aarch64.so.1',
		needed: ['libc.so'],
	})
	assert.equal(ambiguous.kind, 'ambiguous')
	assert.equal(classifyElf(base).kind, 'unknown')
})

test('readElfDynamicInfo 读 interp / NEEDED / RUNPATH，非 ELF 返回 null', (t) => {
	const root = workspace(t)
	write(join(root, 'not-elf'), 'hello', 0o644)
	assert.equal(readElfDynamicInfo(join(root, 'not-elf')), null)
})

test('patchElfRpaths 给 bionic 加假前缀兜底、给 glibc 只写 $ORIGIN，歧义直接失败', (t) => {
	if (spawnSync('patchelf', ['--version']).status !== 0) {
		t.skip('没有 patchelf')
		return
	}
	const sample = ['/bin/true', '/usr/bin/true', '/bin/false'].find(
		(path) => existsSync(path) && readElfDynamicInfo(path)?.bits === 64,
	)
	if (sample === undefined) {
		t.skip('宿主机没有可用的 64 位 ELF 样本')
		return
	}
	const root = workspace(t)
	mkdirSync(join(root, 'usr/bin'), { recursive: true })
	mkdirSync(join(root, 'usr/lib'), { recursive: true })
	const foreign = join(root, 'usr/bin/foreign')
	const bionic = join(root, 'usr/bin/bionic')
	copyFileSync(sample, foreign)
	copyFileSync(sample, bionic)
	// 把 glibc 的 NEEDED 换成 bionic 的 libc.so：样本变成 bionic，且不再有 libc.so.6。
	const replaced = spawnSync('patchelf', ['--replace-needed', 'libc.so.6', 'libc.so', bionic], {
		encoding: 'utf8',
	})
	if (replaced.status !== 0) {
		t.skip('样本没有 libc.so.6 可替换')
		return
	}
	const rpathOf = (path) => spawnSync('patchelf', ['--print-rpath', path], { encoding: 'utf8' }).stdout.trim()

	patchElfRpaths({ runtimeRoot: root })
	assert.equal(rpathOf(foreign), '$ORIGIN/../lib')
	assert.equal(rpathOf(bionic), '$ORIGIN/../lib:/data/data/com.termux/files/usr/lib')

	// 歧义：既有外来 NEEDED 又有假前缀 RUNPATH → 构建失败，不猜。
	const ambiguous = join(root, 'usr/bin/ambiguous')
	copyFileSync(sample, ambiguous)
	spawnSync('patchelf', ['--set-rpath', '/data/data/com.termux/files/usr/lib', ambiguous])
	assert.throws(() => patchElfRpaths({ runtimeRoot: root }), /无法判定 ELF/)
})

