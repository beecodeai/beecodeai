/**
 * packages.lock.json 与资产文件命名。
 *
 * 资产清单是构建的唯一事实来源：文件名、大小、sha256 都从这里读；
 * 移动云盘拒收带 ASCII 冒号的文件名，所以 deb 文件名在这里做可逆规范化。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT, fail } from './build-common.mjs'

export function sha256File(path) {
	const hash = createHash('sha256')
	hash.update(readFileSync(path))
	return hash.digest('hex')
}

/**
 * 移动云盘拒收带 ASCII 冒号的文件名；Debian 版本号只允许字母数字与 . + - : ~，
 * 不含下划线，所以把 `:` 换成 `_` 是无歧义、可逆的。
 */
export function normalizeAssetName(name) {
	return name.replace(/:/g, '_')
}

const DEB_FILE_PATTERN = /^(.+?)_(.+?)_(aarch64|all)\.deb$/

/** 按 lock 里的规范化文件名解析包信息；版本段的下划线还原成 epoch 冒号。 */
export function parseDebFileName(file) {
	const match = DEB_FILE_PATTERN.exec(file)
	if (!match) return null
	return { package: match[1], version: match[2].replace(/_/g, ':'), arch: match[3] }
}

/**
 * bootstrap 官方 ZIP 的文件名：按 Termux 官方 release tag 派生。
 *
 * 云盘 bootstrap/ 是全体分支共用的一份，文件名必须带版本号：固定名会被别的分支的升级覆盖，
 * 其他分支（含主干）的锁当场校验失败。
 */
export function bootstrapFileName(version) {
	return `bootstrap-aarch64-${version}.zip`
}

/**
 * 进 APK 的 zst 文件名：官方版本 + 内容 sha 前 12 位。
 *
 * 同一官方版本重打包时内容会变（例如补回空目录），文件名跟着内容变；
 * 不在版本号后面叠我们自己的 repack 序号，避免把内部打包次数伪装成 Termux 版本。
 */
export function bootstrapZstdFileName(version, zstdSha256) {
	return `bootstrap-aarch64-${version}-${zstdSha256.slice(0, 12)}.zip.zst`
}

/**
 * 锁里的 bootstrap 文件名和版本不一致时返回问题描述。
 *
 * 只在使用资产之前校验（构建、夜间检查），不放在 readLock 里：升级 bootstrap 时锁必然经过
 * 「version 已是新版、file 还是上一版」的中间态，pack-bootstrap.mjs 要靠那时读到的锁来算并回填文件名。
 */
export function bootstrapFileNameProblem(lock) {
	const file = bootstrapFileName(lock.termuxBootstrap.version)
	if (lock.termuxBootstrap.file !== file) {
		return `packages.lock.json 的 termuxBootstrap.file 应为 ${file}（文件名按 Termux 官方 release tag 派生；用 pack-bootstrap.mjs 生成）`
	}
	if (!lock.termuxBootstrap.zstdSha256) return 'packages.lock.json 的 termuxBootstrap 缺少 zstdSha256'
	const zstdFile = bootstrapZstdFileName(lock.termuxBootstrap.version, lock.termuxBootstrap.zstdSha256)
	if (lock.termuxBootstrap.zstdFile !== zstdFile) {
		return `packages.lock.json 的 termuxBootstrap.zstdFile 应为 ${zstdFile}（文件名带 zst 内容 sha 前 12 位：云盘 bootstrap/ 全体分支共用，同一官方版本重打包靠内容区分）`
	}
	return null
}

export function readLock(repoRoot = REPO_ROOT) {
	const path = join(repoRoot, 'deploy/android-runtime/packages.lock.json')
	const lock = JSON.parse(readFileSync(path, 'utf8'))
	if (lock.schemaVersion !== 1) fail(`packages.lock.json schemaVersion 不支持：${lock.schemaVersion}`)
	for (const key of ['termux', 'pi', 'meilisearch', 'vision', 'sysroot', 'termuxBootstrap', 'ccusage', 'tzdata']) {
		if (!lock[key]) fail(`packages.lock.json 缺少 ${key} 段`)
	}
	return lock
}
