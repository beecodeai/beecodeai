/**
 * 组装流程：按顺序把资产、prefix、运行时内容拼成运行树，最后打成一个 tar.zst。
 *
 * 顺序有意义：链接物化与启动自愈清单必须在全部内容就位之后。
 */

import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installAndroidJars } from './build-android-jars.mjs'
import { verifyAssets } from './build-assets.mjs'
import { androidToolsSkipList, extractPrefix, installSysroot } from './build-cache.mjs'
import { installBeanshell, installBrowser, installCcusage, installScreen, installTimezone, installVision, prunePiRuntime } from './build-commands.mjs'
import { DEFAULT_ASSETS_DIR, DEFAULT_BUILD_CACHE_DIR, REPO_ROOT, fail, log, run, runCapture } from './build-common.mjs'
import { patchElfRpaths } from './build-elf.mjs'
import { readLock } from './build-lock.mjs'
import { copyPrefixFiles, installNativePrebuilt, materializePrefixLinks } from './build-prefix.mjs'
import { verifyPackedArchive, verifyRuntime } from './build-verify.mjs'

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
	copyPrefixFiles({ prefixRoot, runtimeRoot, skipFiles })
	patchElfRpaths({ runtimeRoot })

	log('安装最小 glibc 运行库（sysroot）')
	installSysroot({
		runtimeRoot,
		debs: assets.sysrootDebs,
		caCert: assets.debs.find((entry) => entry.package === 'ca-certificates'),
		cacheRoot: DEFAULT_BUILD_CACHE_DIR,
	})
	installNativePrebuilt({ runtimeRoot, prefixRoot, prebuiltDir: assets.prebuiltDir })

	log('安装 ccusage')
	installCcusage({ runtimeRoot, archivePath: assets.ccusagePath })

	log('安装时区数据')
	installTimezone({ runtimeRoot, debPath: assets.tzdataPath })

	log('解包 Pi 运行时')
	run('tar', ['--zstd', '-xf', assets.piPath, '-C', runtimeRoot])
	prunePiRuntime({ runtimeRoot })

	log('安装 vision 命令与模型')
	installVision({ runtimeRoot, visionModels: assets.visionModels })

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
	materializePrefixLinks({ prefixRoot, runtimeRoot })

	// 下面三步只往清单追加条目（shim 的 Pi 入口、Meilisearch、libbun），不会再重生成清单。
	log('安装 libandroid-shmem 与 Pi 入口')
	runCapture(process.execPath, [join(REPO_ROOT, 'webapp/scripts/install-runtime-shim.mjs'), '--runtime', runtimeRoot])

	log('安装 Meilisearch 产物')
	runCapture(process.execPath, [
		join(REPO_ROOT, 'deploy/meilisearch-android/install.mjs'),
		'--runtime',
		runtimeRoot,
		'--artifact',
		assets.meiliArtifact,
	])

	log('安装 libbun 产物（launcher + 运行时 + ART 宿主）')
	runCapture(process.execPath, [
		join(REPO_ROOT, 'deploy/libbun/install.mjs'),
		'--runtime',
		runtimeRoot,
		'--artifact-dir',
		assets.libbunDir,
	])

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
	return { runtimeRoot }
}

/** 把运行树打成一个 tar.zst；安装器和自愈都只认这一个制品。 */
export function packRuntimeAssets(runtimeRoot) {
	const assetsRoot = dirname(runtimeRoot)
	const archiveName = 'runtime.tar.zst'
	const stage = mkdtempSync(join(assetsRoot, '.runtime-pack-'))
	try {
		const packed = join(stage, 'runtime')
		mkdirSync(packed)
		copyFileSync(join(runtimeRoot, 'integrity.json'), join(packed, 'integrity.json'))
		const tarPath = join(stage, 'runtime.tar')
		run('tar', ['-C', runtimeRoot, '--format=gnu', '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--exclude=integrity.json', '-cf', tarPath, '.'])
		const entries = verifyPackedArchive({ runtimeRoot, tarPath })
		// -19 的默认窗口（8 MB）够不到 tar 里跨目录的长距离重复；--long=26（64 MB 窗口）在
		// 同一份 763 MB 归档上省 6.78 MiB，--ultra -22 再省 2.2 MiB（只花构建 CPU，帧格式与
		// 解压内存不变）。解压侧用 zstd-jni 1.5.7 的 ZstdInputStream，默认窗口上限 27，26 不会超限。
		run('zstd', ['-q', '-T4', '--ultra', '-22', '--long=26', tarPath, '-o', join(stage, archiveName)])
		rmSync(runtimeRoot, { recursive: true })
		renameSync(packed, runtimeRoot)
		renameSync(join(stage, archiveName), join(assetsRoot, archiveName))
		const size = statSync(join(assetsRoot, archiveName)).size
		log(`运行时 tar.zst：${entries} 个条目，${Math.round(size / 1024 / 1024)} MB`)
	} finally {
		rmSync(stage, { recursive: true, force: true })
	}
}
