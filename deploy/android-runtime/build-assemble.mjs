/**
 * 组装流程：按顺序把资产、prefix、运行时内容拼成运行树，最后打成一个 tar.zst。
 *
 * 顺序有意义：链接物化与启动自愈清单必须在全部内容就位之后。
 *
 * 组装时按出处记录「哪些路径来自第三方下载资产」：{@link trackThirdParty} 在步骤前后各看一次
 * 运行树，新增路径进基线段，其余一律进产物段。分段不需要维护路径清单——新增的本仓库文件
 * 自动归产物段（最坏自己被重压一次），新增的第三方资产只要包进跟踪步骤就自动归基线。
 */

import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installAndroidJars } from './build-android-jars.mjs'
import { verifyAssets } from './build-assets.mjs'
import { androidToolsSkipList, extractPrefix, installSysroot, materializeCache } from './build-cache.mjs'
import { installBeanshell, installBrowser, installCcusage, installScreen, installTimezone, installVisionCommands, installVisionModels, prunePiRuntime } from './build-commands.mjs'
import { DEFAULT_ASSETS_DIR, DEFAULT_BUILD_CACHE_DIR, REPO_ROOT, fail, log, run, runCapture } from './build-common.mjs'
import { patchElfRpaths } from './build-elf.mjs'
import { readLock } from './build-lock.mjs'
import { copyPrefixFiles, installNativePrebuilt, installNodePlatformShim, materializePrefixLinks } from './build-prefix.mjs'
import { verifyPackedArchive, verifyRuntime, walkTreeEntries } from './build-verify.mjs'

export function assemble({
	runtimeRoot,
	webDir,
	assetsDir = DEFAULT_ASSETS_DIR,
	buildId = process.env.BEECODEAI_BUILD_ID,
	deployment = process.env.BEECODEAI_APP_ENV || 'prod',
	lock = readLock(),
}) {
	if (!buildId) fail('缺少 buildId（环境变量 BEECODEAI_BUILD_ID 或 --build-id）')
	if (!/^\d{14}-[0-9a-f]{12}$/.test(buildId)) fail(`buildId 格式不对：${buildId}`)
	if (!existsSync(webDir)) fail(`webapp 构建产物不存在：${webDir}`)

	log(`资产目录：${assetsDir}`)
	log(`解包缓存：${DEFAULT_BUILD_CACHE_DIR}`)
	const assets = verifyAssets({ assetsDir, lock })
	// bootstrap 放进 assets 根（不是 runtime/ 里）：安装器从 APK assets 直接解压，不进 manifest。
	// 只放构建期转好的 .tar.zst 一份（软链与权限位都在 tar 条目里）；官方 ZIP 本身留作构建校验与
	// 清单来源，不进包。可执行位不再需要 exec.txt：客户端直接取 tar 条目的 mode。
	const assetRoot = dirname(runtimeRoot)
	mkdirSync(assetRoot, { recursive: true })
	copyFileSync(assets.bootstrapArchivePath, join(assetRoot, 'termux-bootstrap.tar.zst'))
	rmSync(join(assetRoot, 'termux-bootstrap.zip'), { force: true })
	rmSync(join(assetRoot, 'termux-bootstrap.zip.zst'), { force: true })
	rmSync(join(assetRoot, 'termux-bootstrap.exec.txt'), { force: true })
	writeFileSync(join(assetRoot, 'termux-bootstrap.version'), `${assets.bootstrapVersion}\n`)
	writeFileSync(join(assetRoot, 'termux-bootstrap.check.txt'), `${assets.bootstrapCheckList.join('\n')}\n`)
	log(
		`Termux bootstrap：${assets.bootstrapVersion}（${Math.round(assets.bootstrapArchiveSize / 1024 / 1024)} MB 压缩，${assets.bootstrapCheckList.length} 个自检条目）`,
	)
	rmSync(runtimeRoot, { recursive: true, force: true })
	mkdirSync(runtimeRoot, { recursive: true })

	const baselinePaths = new Set()
	const thirdParty = (fn) => trackThirdParty(baselinePaths, runtimeRoot, fn)

	log('构建 server（bun bundle）')
	run('bun', ['scripts/build-production.mjs', '--output', join(runtimeRoot, 'server/dist'), '--deployment', deployment, '--pglite-db', join(runtimeRoot, 'db')], {
		cwd: join(REPO_ROOT, 'server'),
		env: { ...process.env, BEECODEAI_BUILD_ID: buildId },
	})
	cpSync(join(REPO_ROOT, 'server/drizzle'), join(runtimeRoot, 'server/drizzle'), { recursive: true })
	cpSync(join(REPO_ROOT, 'server/package.json'), join(runtimeRoot, 'server/package.json'))

	// 制品清单随 APK 发布：只复制 metadata.json（几 KB），二进制不进包。
	// 服务端把 BEECODEAI_SERVER_ARTIFACTS_DIR 指到这个目录，所有读元数据的路径就统一到本 buildId 了。
	if (process.env.BEECODEAI_SKIP_ARTIFACTS === '1') {
		log('跳过制品清单（--without-artifacts）：该包不提供桌面安装')
	} else {
		const metadataPath = join(REPO_ROOT, 'build/server-artifacts', buildId, 'metadata.json')
		if (!existsSync(metadataPath)) {
			fail(
				`缺少 ${buildId} 的制品 metadata.json；请用 build-all --with-app-server 或 build-app-server --artifacts 同批构建`,
			)
		}
		const target = join(runtimeRoot, 'server-artifacts', buildId)
		mkdirSync(target, { recursive: true })
		cpSync(metadataPath, join(target, 'metadata.json'))
		log(`制品清单: ${buildId}`)
	}

	log('构建 daemon（bun JS bundle）')
	run('bun', ['scripts/build-production.mjs', '--bundle-dir', join(runtimeRoot, 'daemon')], {
		cwd: join(REPO_ROOT, 'daemon'),
		env: { ...process.env, BEECODEAI_BUILD_ID: buildId },
	})

	// webapp 构建产物不再复制进 runtime：App 的 WebView 用 APK 里的 assets/public，
	// Server 的静态目录（runtime/web）由安装器在首装时从同一份 assets/public 复制出来，
	// WEB_ROOT 仍指向 runtime/web（省一份 APK 副本，解包后的磁盘占用不变）。

	// 内置技能随 runtime 一起进 APK；RuntimeProvisioner 在 data/home 建好后复制到 ~/.agents/skills。
	log('复制内置技能')
	cpSync(join(REPO_ROOT, 'deploy/android-runtime/skills'), join(runtimeRoot, 'skills'), { recursive: true })

	const prefixRoot = extractPrefix({ debs: assets.debs, lock, cacheRoot: DEFAULT_BUILD_CACHE_DIR })
	// android-tools 整包只取 bin/adb（fastboot/lpmake 等在手机上用不到，notices 也只登记 bin/adb）。
	const androidTools = assets.debs.find((entry) => entry.package === 'android-tools')
	const skipFiles = androidTools ? androidToolsSkipList({ debPath: androidTools.path }) : new Set()
	if (skipFiles.size > 0) log(`android-tools: 只保留 bin/adb，跳过 ${skipFiles.size} 个文件`)
	thirdParty(() => copyPrefixFiles({ prefixRoot, runtimeRoot, skipFiles }))
	patchElfRpaths({ runtimeRoot })

	log('安装最小 glibc 运行库（sysroot）')
	thirdParty(() =>
		installSysroot({
			runtimeRoot,
			debs: assets.sysrootDebs,
			caCert: assets.debs.find((entry) => entry.package === 'ca-certificates'),
			cacheRoot: DEFAULT_BUILD_CACHE_DIR,
		}),
	)
	thirdParty(() => installNativePrebuilt({ runtimeRoot, prefixRoot, prebuiltDir: assets.prebuiltDir }))
	installNodePlatformShim({ runtimeRoot })

	log('安装 ccusage')
	thirdParty(() => installCcusage({ runtimeRoot, archivePath: assets.ccusagePath }))

	log('安装时区数据')
	thirdParty(() => installTimezone({ runtimeRoot, debPath: assets.tzdataPath }))

	log('解包 Pi 运行时')
	thirdParty(() => {
		run('tar', ['--zstd', '-xf', assets.piPath, '-C', runtimeRoot])
		prunePiRuntime({ runtimeRoot })
	})

	log('安装 vision 命令与模型')
	installVisionCommands({ runtimeRoot })
	thirdParty(() => installVisionModels({ runtimeRoot, visionModels: assets.visionModels }))

	log('安装 browser 管理命令')
	installBrowser({ runtimeRoot })

	log('安装 screen 命令')
	installScreen({ runtimeRoot })

	log('安装 beanshell 命令')
	installBeanshell({ runtimeRoot })

	log('构建 Android jar（screen-service / vtree）')
	installAndroidJars({ runtimeRoot })

	cpSync(join(dirname(fileURLToPath(import.meta.url)), 'zstd-jni-licenses'),
		join(runtimeRoot, 'usr/share/licenses/zstd-jni'), { recursive: true })
	cpSync(join(dirname(fileURLToPath(import.meta.url)), 'commons-compress-licenses'),
		join(runtimeRoot, 'usr/share/licenses/commons-compress'), { recursive: true })

	log('物化 prefix 符号链接')
	thirdParty(() => materializePrefixLinks({ prefixRoot, runtimeRoot }))

	// 下面三步只往清单追加条目（shim 的 Pi 入口、Meilisearch、libbun），不会再重生成清单。
	log('安装 libandroid-shmem 与 Pi 入口')
	runCapture(process.execPath, [join(REPO_ROOT, 'webapp/scripts/install-runtime-shim.mjs'), '--runtime', runtimeRoot])

	log('安装 Meilisearch 产物')
	thirdParty(() =>
		runCapture(process.execPath, [
			join(REPO_ROOT, 'deploy/meilisearch-android/install.mjs'),
			'--runtime',
			runtimeRoot,
			'--artifact',
			assets.meiliArtifact,
		]),
	)

	log('安装 libbun 产物（launcher + 运行时 + ART 宿主）')
	thirdParty(() =>
		runCapture(process.execPath, [
			join(REPO_ROOT, 'deploy/libbun/install.mjs'),
			'--runtime',
			runtimeRoot,
			'--artifact-dir',
			assets.libbunDir,
		]),
	)

	// 启动自愈清单要在全部资产就位后生成（shim/Meilisearch/libbun 之后）。
	log('生成启动自愈清单')
	const integrityOutput = runCapture(process.execPath, [
		join(REPO_ROOT, 'webapp/scripts/build-runtime-integrity.mjs'),
		'--runtime',
		runtimeRoot,
	])
	log(integrityOutput.trim())
	if (!existsSync(join(runtimeRoot, 'integrity.json'))) {
		fail('缺少启动自愈清单：' + join(runtimeRoot, 'integrity.json'))
	}

	verifyRuntime({ runtimeRoot, lock })
	return { runtimeRoot, baselinePaths }
}

/** 基线帧在本机缓存里的目录名（与 prefix / sysroot 缓存同一父目录）。 */
const ARCHIVE_CACHE_KIND = 'runtime-archive'

/** 缓存目录里那一份基线帧的文件名。 */
const BASELINE_FRAME = 'baseline.tar.zst'

/**
 * 跟踪一个「安装第三方下载资产」的步骤：执行前后各遍历一次运行树，新增的路径记进基线集合。
 *
 * 分段靠出处派生，不靠维护路径清单：
 * - 基线要满足「内容只随第三方资产变」，否则键每次都换、缓存永远不命中。这里只认步骤新增的
 *   路径，本仓库写出的路径（哪怕后来覆盖了第三方路径）都不会被算进来，除非它是这个步骤建的。
 * - 新增的本仓库产物自动落进产物段，最坏只是自己被重压一次；新增的第三方步骤忘了包一层，
 *   它的文件落进产物段——慢一点，但不会出错包。
 */
export function trackThirdParty(baselinePaths, runtimeRoot, fn) {
	const before = new Set(walkTreeEntries(runtimeRoot).map((entry) => entry.path))
	fn()
	for (const entry of walkTreeEntries(runtimeRoot)) {
		if (!before.has(entry.path)) baselinePaths.add(entry.path)
	}
}

/**
 * 把条目显式写进 tar 的 -T 清单（配合 --no-recursion），两段因此天然互补、不会重叠。
 *
 * 名字自己排序：--sort=name 只作用于目录扫描，-T 的清单按原样使用，而 readdirSync 的顺序
 * 不保证稳定。基线 tar 的字节决定缓存键，顺序一抖缓存就永远不命中。
 */
function writeTarList(listPath, entries) {
	const sorted = [...entries].sort((left, right) => (left.path < right.path ? -1 : 1))
	writeFileSync(listPath, sorted.map((entry) => `./${entry.path}\n`).join(''))
}

/**
 * 丢掉基线 tar 的结尾标记（两个 512 字节全零块），让它能和产物 tar 拼成一个 tar 流。
 *
 * 基线必须用 --blocking-factor=1 打：默认记录大小会在 EoA 之后补最多 10240 字节空块，
 * 那时只切 1024 字节仍留着空块，tar 读到空块就认为归档结束，产物段整段读不到
 * （实测静默丢 648 个条目，且解压字节数看起来正常）。
 */
function stripTarEndMarker(tarPath) {
	const size = statSync(tarPath).size
	if (size < 2048 || size % 512 !== 0) fail(`基线 tar 尺寸异常：${size} 字节`)
	const fd = openSync(tarPath, 'r')
	try {
		const tail = Buffer.alloc(1024)
		if (readSync(fd, tail, 0, 1024, size - 1024) !== 1024 || tail.some((byte) => byte !== 0)) {
			fail('基线 tar 结尾不是两个空块，不能和产物 tar 拼接（检查 tar 的 --blocking-factor=1）')
		}
	} finally {
		closeSync(fd)
	}
	truncateSync(tarPath, size - 1024)
}

/** 流式算 sha256：基线 tar 有 650 MB，不能整个读进内存。 */
function sha256Path(path) {
	const hash = createHash('sha256')
	const fd = openSync(path, 'r')
	const buffer = Buffer.alloc(1024 * 1024)
	try {
		let position = 0
		for (;;) {
			const read = readSync(fd, buffer, 0, buffer.length, position)
			if (read <= 0) break
			hash.update(buffer.subarray(0, read))
			position += read
		}
	} finally {
		closeSync(fd)
	}
	return hash.digest('hex')
}

/**
 * 把运行树打成一个 tar.zst；安装器和自愈都只认这一个制品。
 *
 * 给了 `baselinePaths` 就打两帧：第三方资产（基线，按内容哈希缓存、只压一次）+ 本仓库产物
 * （每次压）。设备侧仍然是一个资产、一次顺序读、同一条合法 tar 流——zstd 解到帧尾会自动进入
 * 下一帧，基线段的 EoA 已在打包时去掉，产物段带着唯一的 EoA。压缩参数与整包时完全一致，体积
 * 只多帧边界丢掉的长距离匹配（实测 +46 KB ~ +0.11 MiB，随运行树内容浮动）。
 *
 * 没给 `baselinePaths`（外部调用只想要一个归档）就打单帧，不多打一个空基线帧。
 */
export function packRuntimeAssets(runtimeRoot, { baselinePaths, cacheRoot = DEFAULT_BUILD_CACHE_DIR } = {}) {
	const assetsRoot = dirname(runtimeRoot)
	const archiveName = 'runtime.tar.zst'
	const stage = mkdtempSync(join(assetsRoot, '.runtime-pack-'))
	try {
		const packed = join(stage, 'runtime')
		mkdirSync(packed)
		copyFileSync(join(runtimeRoot, 'integrity.json'), join(packed, 'integrity.json'))

		// integrity.json 单独作为 APK 资产，不进归档（安装器不需要它）。
		const entries = walkTreeEntries(runtimeRoot).filter((entry) => entry.path !== 'integrity.json')

		// --blocking-factor=1：两段都正好结束在 EoA，归档尾部没有空块填充。
		// 一是基线那段必须能整段截掉 EoA 再和产物段拼接；二是拼出来的 tar 流正好结束在 EoA，
		// 读的人不会读到「EoA 之后还有一段零」而在中途放弃（流式管道下表现为 SIGPIPE）。
		const tarFlags = ['-C', runtimeRoot, '--format=gnu', '--no-recursion', '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--blocking-factor=1']
		// -19 的默认窗口（8 MB）够不到 tar 里跨目录的长距离重复；--long=26（64 MB 窗口）在
		// 同一份 763 MB 归档上省 6.78 MiB，--ultra -22 再省 2.2 MiB（只花构建 CPU，帧格式与
		// 解压内存不变）。解压侧用 zstd-jni 1.5.7 的 ZstdInputStream，默认窗口上限 27，26 不会超限。
		const zstdFlags = ['-q', '-T0', '--ultra', '-22', '--long=26']
		const archivePath = join(stage, archiveName)
		const frameSize = (path) => Math.round(statSync(path).size / 1024 / 1024)
		let frameNote = ''

		if (!baselinePaths) {
			const list = join(stage, 'runtime.list')
			writeTarList(list, entries)
			const tarPath = join(stage, 'runtime.tar')
			run('tar', [...tarFlags, '-T', list, '-cf', tarPath])
			run('zstd', [...zstdFlags, tarPath, '-o', archivePath, '-f'])
		} else {
			const baseline = entries.filter((entry) => baselinePaths.has(entry.path))
			const product = entries.filter((entry) => !baselinePaths.has(entry.path))

			const baselineList = join(stage, 'baseline.list')
			writeTarList(baselineList, baseline)
			const baselineTar = join(stage, 'baseline.tar')
			run('tar', [...tarFlags, '-T', baselineList, '-cf', baselineTar])
			stripTarEndMarker(baselineTar)
			const baselineFrame = join(
				materializeCache({
					cacheRoot,
					kind: ARCHIVE_CACHE_KIND,
					key: sha256Path(baselineTar),
					populate: (staging) => run('zstd', [...zstdFlags, baselineTar, '-o', join(staging, BASELINE_FRAME), '-f']),
				}),
				BASELINE_FRAME,
			)

			const productList = join(stage, 'product.list')
			writeTarList(productList, product)
			const productTar = join(stage, 'product.tar')
			run('tar', [...tarFlags, '-T', productList, '-cf', productTar])
			const productFrame = join(stage, 'product.tar.zst')
			run('zstd', [...zstdFlags, productTar, '-o', productFrame, '-f'])

			copyFileSync(baselineFrame, archivePath)
			appendFileSync(archivePath, readFileSync(productFrame))
			frameNote = `（基线帧 ${frameSize(baselineFrame)} MB + 产物帧 ${frameSize(productFrame)} MB）`
		}

		// 校验的是最终 .zst：解出来再和运行树逐条比对。基线 EoA 没截干净会在这里当场失败
		// （表现是归档缺掉产物段那一批条目），不会带着错包出构建。
		const unpackedTar = join(stage, 'verify.tar')
		run('zstd', ['-q', '-d', archivePath, '-o', unpackedTar, '-f'])
		const entriesInArchive = verifyPackedArchive({ runtimeRoot, tarPath: unpackedTar })
		rmSync(unpackedTar, { force: true })

		rmSync(runtimeRoot, { recursive: true })
		renameSync(packed, runtimeRoot)
		renameSync(archivePath, join(assetsRoot, archiveName))
		const size = statSync(join(assetsRoot, archiveName)).size
		log(`运行时 tar.zst：${entriesInArchive} 个条目，${Math.round(size / 1024 / 1024)} MB${frameNote}`)
	} finally {
		rmSync(stage, { recursive: true, force: true })
	}
}
