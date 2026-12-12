/**
 * 手机服务端版 APK 的运行时产物拼装。
 *
 * 产物目录 `webapp/android/app/src/server/assets/runtime` 被 gitignore，由本脚本生成：
 *
 *   usr/    Termux aarch64 包（离线 deb 归档解包 + patchelf 重写 RUNPATH）
 *   pi/     Pi 运行时 node_modules（离线归档）
 *   server/ 本仓库 server 构建产物 + drizzle 迁移
 *   web/    本仓库 webapp 构建产物
 *   daemon/ 本仓库 daemon 的 JS bundle（由 usr/bin/bun 执行）
 *
 * 第三方产物（deb 包、Pi 归档、Meilisearch 二进制、ccusage 归档）不入库：放中国移动云盘
 * `/构建依赖/beecodeai/android-runtime/`，逐文件存放；同步到本机全局缓存后直接用于构建
 * （默认就读这个目录，`--assets-dir` 只用于覆盖）。
 * 具体清单与校验值见同目录 packages.lock.json，准备步骤见 README.md。
 *
 * 为什么要这个脚本：这份产物以前是手工拼的快照，主干加迁移后不会更新（0014 缺失）、
 * adb 及其依赖从未放进去、清单只能靠手改。现在每次构建都从当次主干产物重新叠加，
 * 最后把运行树打成一个 tar.zst（目录/权限/链接随条目走，不再维护安装清单）。
 *
 * 代码按构建阶段拆在同目录的 build-*.mjs；本文件只做命令行入口，
 * 并原样转发原有导出（测试、同目录的 pack-bootstrap.mjs / update-lock.mjs 与 deploy/ci 都按它导入）。
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_ASSETS_DIR, RuntimeBuildError, fail, log } from './build-common.mjs'
import { assemble, packRuntimeAssets } from './build-assemble.mjs'

// 对外接口保持不变：下面逐个转发原有导出名，调用方仍然只认 build.mjs。
export { RuntimeBuildError, REMOTE_ASSETS_DIR, DEFAULT_ASSETS_DIR, DEFAULT_BUILD_CACHE_DIR } from './build-common.mjs'
export {
	allocatePrebuiltLabel,
	sha256File,
	normalizeAssetName,
	debPackageName,
	debVersion,
	bootstrapFiles,
	ccusageFile,
	libbunDir,
	lockDirs,
	lockEntriesUnder,
	lockEntry,
	meilisearchFiles,
	prebuiltFiles,
	readLock,
	singleFile,
	verifyLockShape,
	visionModels,
	writeLock,
} from './build-lock.mjs'
export { readZipEntryTable, readZipEntries, readZipEntryText, parseSymlinkList, isCriticalBootstrapPath, buildBootstrapCheckList, verifyBootstrapZip, verifyAssets } from './build-assets.mjs'
export { materializeCache, extractPrefix, extractSysroot, sysrootCacheKey, parseDebFileList, androidToolsSkipList } from './build-cache.mjs'
export { copyPrefixFiles, installNodePlatformShim, materializePrefixLinks } from './build-prefix.mjs'
export { ELF_PAGE_ALIGNMENT, ELF_ALIGNMENT_ALLOWLIST, readElfLoadAligns, verifyElfAlignment, verifyBootstrapAlignment, readElfDynamicInfo, classifyElf, patchElfRpaths } from './build-elf.mjs'
export { prunePiRuntime, installScreen, installBeanshell, installVisionCommands, installVisionModels } from './build-commands.mjs'
export { resolveAndroidSdk, installAndroidJars } from './build-android-jars.mjs'
export { verifyRuntime, verifyPackedArchive, walkTreeEntries } from './build-verify.mjs'
export { assemble, packRuntimeAssets, trackThirdParty } from './build-assemble.mjs'

function arg(argv, name, fallback) {
	const index = argv.indexOf(name)
	if (index < 0) return fallback
	const value = argv[index + 1]
	if (!value || value.startsWith('--')) fail(`${name} 需要一个值`)
	return value
}

function main() {
	const argv = process.argv.slice(2)
	const runtimeRoot = resolve(arg(argv, '--runtime') ?? fail('缺少 --runtime <assets/runtime 目录>'))
	const webDir = resolve(arg(argv, '--web') ?? fail('缺少 --web <webapp 构建产物目录>'))
	const assetsDir = resolve(arg(argv, '--assets-dir', process.env.BEECODEAI_ANDROID_RUNTIME_DIR ?? DEFAULT_ASSETS_DIR))
	const buildId = arg(argv, '--build-id', process.env.BEECODEAI_BUILD_ID)
	const deployment = arg(argv, '--deployment', process.env.BEECODEAI_APP_ENV || 'prod')
	const { baselinePaths } = assemble({ runtimeRoot, webDir, assetsDir, buildId, deployment })
	packRuntimeAssets(runtimeRoot, { baselinePaths })
	log('完成')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		main()
	} catch (error) {
		if (error instanceof RuntimeBuildError) {
			console.error(error.message)
			process.exit(1)
		}
		throw error
	}
}
