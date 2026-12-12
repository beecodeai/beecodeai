/**
 * deb 解包与全局解包缓存（prefix / sysroot）。
 *
 * 缓存键由 deb 集合（以及 sysroot 的 /etc 模板）派生，同一份包集合只解一次；
 * 发布用原子改名，多个构建并发冷启动时只保留完整的一份。
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { join, relative } from 'node:path'
import { CACHE_LAYOUT_VERSION, NATIVE_SOURCE_DIR, fail, log, runCapture } from './build-common.mjs'

/** sysroot 的 /etc 模板（仓库内文件，和 deb 一起决定缓存键，见 sysrootTemplatesFingerprint）。 */
const SYSROOT_TEMPLATES = ['nsswitch.conf', 'hosts', 'passwd', 'group']

/**
 * 包名 ≠ 命令名的补链。
 *
 * netcat-openbsd 只提供 usr/bin/netcat-openbsd，没有 nc：不补链的话 `nc` 会按 PATH
 * 落到 /system/bin/nc（toybox），我们打包的这份永远调不到。这里在解包后的 prefix 里
 * 补符号链接，manifest 会按符号链接生成 LINK 行，安装器照常重建。
 */
function ensureCompatLinks(prefixRoot) {
	// prefixRoot 本身就是 …/files/usr，只拼 bin/。
	const targets = [['bin/nc', 'netcat-openbsd']]
	for (const [linkPath, target] of targets) {
		const link = join(prefixRoot, linkPath)
		if (existsSync(link)) continue
		// 声明式补链：目标不存在说明「以为要补的东西根本没进包」，静默跳过会把问题藏起来。
		if (!existsSync(join(prefixRoot, 'bin', target))) fail(`补链目标不存在：${target}`)
		symlinkSync(target, link)
		log(`补符号链接：${linkPath} -> ${target}`)
	}
}

/**
 * 同一键可由多个任务解包，各自在临时目录准备，原子改名发布完整目录。
 * 正式目录只读；并发输家只清自己的临时目录，不碰赢家的目录。
 */
export function materializeCache({ cacheRoot, kind, key, populate }) {
	const parent = join(cacheRoot, kind)
	const root = join(parent, key)
	const complete = join(root, '.complete')
	if (existsSync(complete)) {
		log(`复用 ${kind} 缓存：${root}`)
		return root
	}
	log(`构建 ${kind} 缓存：${root}`)
	mkdirSync(parent, { recursive: true })
	const staging = mkdtempSync(join(parent, `.tmp-${key}-`))
	try {
		populate(staging)
		mkdirSync(join(staging, '.complete'))
		try {
			renameSync(staging, root)
		} catch (error) {
			if (!['ENOTEMPTY', 'EEXIST'].includes(error.code) || !existsSync(complete)) throw error
		}
		return root
	} finally {
		rmSync(staging, { recursive: true, force: true })
	}
}

/** 解包全部 deb 到 prefix 树，结果按 lock 内容做缓存（同一份包集合只解一次）。 */
export function extractPrefix({ debs, lock, cacheRoot }) {
	const key = createHash('sha256')
		.update(`prefix-${CACHE_LAYOUT_VERSION}\n`)
		.update(debs.map((d) => d.sha256).join('\n'))
		.digest('hex')
		.slice(0, 16)
	const root = materializeCache({
		cacheRoot,
		kind: 'prefix',
		key,
		populate: (staging) => {
			// Termux deb 内部是绝对路径 /data/data/com.termux/files/usr/…，解包后从 files/usr 取 prefix。
			for (const entry of debs) {
				runCapture('dpkg-deb', ['-x', entry.path, staging])
			}
			// 补链也在发布前做完：发布后的缓存不允许再被任何构建修改
			// （两个构建同时补链时，后到的那个会因 EEXIST 直接退出）。
			ensureCompatLinks(join(staging, 'data/data/com.termux/files/usr'))
		},
	})
	const prefixRoot = join(root, 'data/data/com.termux/files/usr')
	if (!existsSync(prefixRoot)) fail(`deb 解包后没有 prefix：${prefixRoot}`)
	log(`prefix 就绪（${debs.length} 个 deb）：${prefixRoot}`)
	return prefixRoot
}

/**
 * 解包 Debian sysroot（glibc 运行库）：只保留运行期需要的 .so 与 nsswitch/hosts/passwd/group。
 *
 * Debian 13 合并了 /usr：deb 里没有 lib/，loader 在 usr/lib/ld-linux-aarch64.so.1。
 * 兼容层把 tree/usr 绑到 /usr、tree/usr/lib 绑到 /lib，所以这里只落一份真实文件（不建符号链接：
 * APK assets 不保存链接，manifest 也不会重建 runtime 树里的链接）。
 */
export function extractSysroot({ debs, cacheRoot, caCert }) {
	const key = sysrootCacheKey(debs, undefined, caCert)
	const root = materializeCache({
		cacheRoot,
		kind: 'sysroot',
		key,
		populate: (staging) => populateSysroot(staging, debs, caCert),
	})
	return join(root, 'tree')
}

/**
 * sysroot 缓存键：deb 集合 + 仓库内的四个 /etc 模板内容。
 * 只改模板、不改 deb 时也必须换键，否则会复用带旧模板的缓存（模板文件名不变，仅靠 mtime 判断不出内容变化）。
 */
export function sysrootCacheKey(debs, templatesDir = join(NATIVE_SOURCE_DIR, 'sysroot-etc'), caCert = null) {
	return createHash('sha256')
		.update(`sysroot-${CACHE_LAYOUT_VERSION}\n`)
		.update(debs.map((entry) => entry.sha256).join('\n'))
		.update('\n')
		.update(caCert?.sha256 ?? 'no-ca')
		.update('\n')
		.update(sysrootTemplatesFingerprint(templatesDir))
		.digest('hex')
		.slice(0, 16)
}

function sysrootTemplatesFingerprint(templatesDir) {
	return SYSROOT_TEMPLATES.map((name) => {
		const path = join(templatesDir, name)
		if (!existsSync(path)) fail('缺少 sysroot 模板：' + path)
		return name + '\0' + readFileSync(path, 'utf8')
	}).join('\n')
}

function populateSysroot(root, debs, caCert) {
	const extracted = join(root, 'raw')
	mkdirSync(extracted, { recursive: true })
	for (const entry of debs) runCapture('dpkg-deb', ['-x', entry.path, extracted])
	const tree = join(root, 'tree')

	const libDir = join(extracted, 'usr/lib/aarch64-linux-gnu')
	if (!existsSync(libDir)) fail('sysroot 解包后没有 usr/lib/aarch64-linux-gnu：' + extracted)
	mkdirSync(join(tree, 'usr/lib/aarch64-linux-gnu'), { recursive: true })
	mkdirSync(join(tree, 'etc'), { recursive: true })
	let libraries = 0
	for (const name of readdirSync(libDir)) {
		if (!name.includes('.so')) continue
		const source = join(libDir, name)
		const target = join(tree, 'usr/lib/aarch64-linux-gnu', name)
		// deb 里的 libstdc++.so.6 / libpcre2-8.so.0 / libtinfo.so.6 是同目录的相对软链。
		// 以前运行树是逐个 APK 资产（assets 不保存链接），所以这里落成真实文件；现在运行树是
		// tar.zst（保存链接），保留软链即可，能省下 3.3 MiB 重复内容。目标不在本次拷贝范围时
		// 退回复制真实文件，避免留下指向树外的断链。
		const linkTarget = lstatSync(source).isSymbolicLink() ? readlinkSync(source) : null
		if (linkTarget && !linkTarget.startsWith('/') && existsSync(join(libDir, linkTarget))) {
			symlinkSync(linkTarget, target)
		} else {
			// copyFileSync 跟随符号链接落成真实文件；cpSync(dereference) 对链接源会报 ERR_FS_EISDIR。
			copyFileSync(source, target)
		}
		libraries++
	}
	const loader = [join(extracted, 'usr/lib/ld-linux-aarch64.so.1'), join(libDir, 'ld-linux-aarch64.so.1')].find(
		(candidate) => existsSync(candidate),
	)
	if (!loader) fail('sysroot 里没有 ld-linux-aarch64.so.1：' + extracted)
	copyFileSync(loader, join(tree, 'usr/lib/ld-linux-aarch64.so.1'))
	/*
	 * musl 的 loader 在 deb 里是软链（usr/lib/ld-musl-aarch64.so.1 → aarch64-linux-musl/libc.so），
	 * 而 APK assets 不保存链接，所以直接落真实文件；musl loader 自己消化 libc 的 DT_NEEDED。
	 * musl 程序只认 /lib/ld-musl-aarch64.so.1，兼容层把 tree/lib 绑到 /lib 与 /usr/lib。
	 */
	const muslLoader = [
		join(extracted, 'usr/lib/aarch64-linux-musl/libc.so'),
		join(extracted, 'usr/lib/ld-musl-aarch64.so.1'),
	].find((candidate) => existsSync(candidate))
	if (!muslLoader) fail('sysroot 里没有 musl libc（musl 包缺失）：' + extracted)
	copyFileSync(muslLoader, join(tree, 'usr/lib/ld-musl-aarch64.so.1'))
	// 自检程序：用 libc-bin 的 getent（glibc 动态 + 离线读 sysroot 的 passwd），
	// 让 App 自检真正经过兼容层（proot + loader + sysroot + 状态 socket），而不是跑系统命令。
	const getent = join(extracted, 'usr/bin/getent')
	if (!existsSync(getent)) fail('sysroot 里没有 usr/bin/getent：' + extracted)
	mkdirSync(join(tree, 'usr/bin'), { recursive: true })
	copyFileSync(getent, join(tree, 'usr/bin/bee-selfcheck'))
	chmodSync(join(tree, 'usr/bin/bee-selfcheck'), 0o755)
	// Debian 的 /etc/nsswitch.conf、/etc/hosts 来自 base-files/base-passwd，不在这几个运行库包里；
	// 兼容层用仓库内的最小模板，避免为了四个小文件再引入一个包（也用确定内容代替发行版默认值）。
	for (const name of SYSROOT_TEMPLATES) {
		copyFileSync(join(NATIVE_SOURCE_DIR, 'sysroot-etc', name), join(tree, 'etc', name))
	}
	/*
	 * CA：glibc 程序零配置要用两处默认路径——curl 等读 /etc/ssl/certs/ca-certificates.crt，
	 * Debian OpenSSL 的 OPENSSLDIR=/usr/lib/ssl 读 /usr/lib/ssl/cert.pem。
	 * 复用运行时已有的 Termux ca-certificates（同一份 Mozilla 根证书），不额外引入 Debian 包。
	 */
	if (!caCert) fail('缺少 ca-certificates deb，无法给 sysroot 放 CA')
	const caExtracted = join(root, 'ca')
	mkdirSync(caExtracted, { recursive: true })
	runCapture('dpkg-deb', ['-x', caCert.path, caExtracted])
	const caBundle = join(caExtracted, 'data/data/com.termux/files/usr/etc/tls/cert.pem')
	if (!existsSync(caBundle)) fail('ca-certificates 里没有 etc/tls/cert.pem：' + caBundle)
	mkdirSync(join(tree, 'etc/ssl/certs'), { recursive: true })
	mkdirSync(join(tree, 'usr/lib/ssl'), { recursive: true })
	copyFileSync(caBundle, join(tree, 'etc/ssl/certs/ca-certificates.crt'))
	copyFileSync(caBundle, join(tree, 'usr/lib/ssl/cert.pem'))
	log('解包 ' + debs.length + ' 个 sysroot deb → ' + libraries + ' 个库 + loader')
	return tree
}

/** 把 sysroot 树放进运行时 assets（usr/lib/bee-sysroot），供兼容层 proot -b 使用。 */
/**
 * 按原样复制目录树：普通文件带权限位复制，软链按**相对**目标重建。
 * 绝对目标若指回树内（缓存树里的物化链接）就换算成相对路径；指到树外直接失败，
 * 避免把构建机的路径打进运行树（真机上是断链，而 verifyRuntime 对绝对目标不做校验）。
 */
export function copyTreePreservingLinks(source, target, root = source) {
	mkdirSync(target, { recursive: true })
	for (const entry of readdirSync(source, { withFileTypes: true })) {
		const from = join(source, entry.name)
		const to = join(target, entry.name)
		if (entry.isSymbolicLink()) {
			const link = readlinkSync(from)
			if (!link.startsWith('/')) {
				symlinkSync(link, to)
				continue
			}
			const relativeTarget = relative(root, link)
			if (relativeTarget.startsWith('..')) fail('软链指向树外，无法相对化：' + from + ' -> ' + link)
			symlinkSync(relativeTarget, to)
			continue
		}
		if (entry.isDirectory()) {
			copyTreePreservingLinks(from, to, root)
			continue
		}
		copyFileSync(from, to)
		chmodSync(to, statSync(from).mode & 0o7777)
	}
}

export function installSysroot({ runtimeRoot, debs, cacheRoot, caCert }) {
	const tree = extractSysroot({ debs, cacheRoot, caCert })
	const target = join(runtimeRoot, 'usr/lib/bee-sysroot')
	rmSync(target, { recursive: true, force: true })
	mkdirSync(target, { recursive: true })
	// deb 里的 libstdc++.so.6 / libpcre2-8.so.0 / libtinfo.so.6 是同目录的相对软链，直接保持软链
	// 能省 3.3 MiB 重复内容。不能用 cpSync(dereference:false)：它会把链接目标改写成构建机的
	// 绝对路径（实测），进包的链接到手机上就是断的。
	copyTreePreservingLinks(join(tree, 'usr'), join(target, 'usr'), join(tree, 'usr'))
	copyTreePreservingLinks(join(tree, 'etc'), join(target, 'etc'), join(tree, 'etc'))
	log('安装 sysroot → ' + target)
}

/**
 * 解析 deb 的文件列表，返回 prefix 相对路径集合（如 bin/fastboot）。
 *
 * android-tools 整包有 12 个二进制（fastboot / lpmake / avbtool …），手机端只用 adb。
 * THIRD-PARTY-NOTICES 登记的也是"仅 bin/adb"，所以按包内清单精确取，而不是靠文件名硬编码。
 */
export function parseDebFileList(output) {
	const paths = new Set()
	for (const line of output.split('\n')) {
		// dpkg-deb -c 行首是权限位：d=目录、l=符号链接、-=普通文件。
		if (!/^[-l]/.test(line)) continue
		const match = /\s\.\/(.+?)(?:\s+->\s+.*)?$/.exec(line)
		if (!match) continue
		const absolute = match[1]
		const marker = '/usr/'
		const index = absolute.indexOf(marker)
		if (index < 0) continue
		paths.add(absolute.slice(index + marker.length))
	}
	return paths
}

/** 从 android-tools 包里挑出除 bin/adb 之外的文件，构建时跳过。 */
export function androidToolsSkipList({ debPath }) {
	const result = spawnSync('dpkg-deb', ['-c', debPath], { encoding: 'utf8' })
	if (result.error) throw result.error
	if (result.status !== 0) fail(`读取 android-tools 包列表失败：${debPath}\n${result.stderr}`)
	const skip = new Set()
	for (const path of parseDebFileList(result.stdout)) {
		if (path === 'bin/adb') continue
		skip.add(path)
	}
	return skip
}
