/**
 * prefix 树进运行树：普通文件按原 mode 复制、符号链接物化、兼容层产物安装。
 *
 * 裁剪清单（SKIPPED_*）决定哪些文件不进包；链接在全部内容就位之后物化，
 * 目标被裁剪的链接直接跳过，写死 Termux 假前缀的目标改成相对路径。
 */

import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { NATIVE_SOURCE_DIR, TERMUX_PREFIX, fail, log, run } from './build-common.mjs'

/**
 * 不进包的目录（相对 prefix 根）。
 *
 * include 是 C 头文件（设备上没有编译原生代码的场景，daemon 构建也禁止 native addon），
 * lib/cmake、lib/pkgconfig、lib 下的 *.a/*.h 同理；
 * man/info 只有 man/info 命令会读，产品不带这两个命令；doc 是各包的文档与
 * copyright 链接，许可证正文统一由 termux-licenses 提供在 usr/share/LICENSES。
 * 上一版产物也没有这些目录（差 27MB 资产、约 35MB APK），这里显式写清楚，避免
 * 又被当成"漏了文件"。
 */
const SKIPPED_PREFIX_DIRS = [
	'include/',
	'share/doc/',
	'share/man/',
	'share/info/',
	'share/aclocal/',
	// 构建期用的开发文件：cmake 配置、pkg-config 描述，运行时都不读。
	'lib/cmake/',
	'lib/pkgconfig/',
	// 设备上没有 man 命令。这些 .gz 还会被 AGP 的资源合并解压并去掉扩展名，
	// 与按源树生成的 manifest 对不上，导致安装器读不到文件（44613 实测）。
	'lib/node_modules/npm/man/',
	// cairo/fontconfig 只有 libcairo 自己用：Pillow 的 _imagingft 走 freetype + raqm，
	// vision 不读系统字体（默认字体数据在 Pillow 包里）。X11 只给 cairo 用。
	'share/X11/',
	'share/fonts/',
	'etc/fonts/',
	'lib/cairo/',
	// git 只在手机上做客户端（clone/fetch/push），不需要服务端与遗留工具。
	'share/gitweb/',
	'share/perl5/',
	// GObject 内省 XML：只在编译期生成语言绑定用，运行时没有任何读取方。
	'share/gir-1.0/',
	// Termux 各包的单元测试二进制（含 fsanitize 构建），设备上没有跑它们的场景。
	'libexec/installed-tests/',
	// PostgreSQL 服务端：数据库已经是 PGlite（db/pglite.wasm），不再起原生 postgres。
	// 备份导出只用 pg_dump、恢复只用 psql（两者只依赖 libpq），见 build-verify 的必需清单。
	'lib/postgresql/',
	'share/postgresql/',
]

/** lib/ 下只给编译用的文件（静态库、头文件）。 */
const SKIPPED_LIB_FILE_PATTERN = /\.(a|h)$/

/**
 * 只给编译用的目录（按模式匹配）。
 *
 * python 的 config-<ver>-<triple>/ 里是 python.o、libpython.a、Makefile 这类嵌入/编译期文件，
 * 设备上没有编译原生代码的场景（daemon 构建也禁止 native addon），进包只增体积；
 * 而且 python.o 是 ET_REL，patchelf 会直接报 wrong ELF type。
 */
const SKIPPED_PREFIX_PATTERNS = [
	// 第三方包的测试套件不是运行时依赖；其中 numpy 的 .pkl.gz 会被 AGP 解压并去掉 .gz 扩展名，
	// 与按源树生成的 manifest 对不上（44613 同类问题），APK 资产校验会直接失败。
	/^lib\/python[^/]*\/site-packages\/.+\/tests\//,
	// git 服务端与遗留工具（daemon/http-backend/http-push/imap 等）：手机不做 git server，
	// clone/fetch/push 依赖的 git-remote-http 保留。
	/^bin\/(scalar|git-shell|git-cvsserver)$/,
	/^libexec\/git-core\/(git-daemon|git-http-backend|git-imap-send|git-http-push|git-http-fetch|git-cvsserver|git-p4|git-archimport|git-cvsimport|git-instaweb)$/,
	// AVIF/AV1 编解码链：vision 只用 PNG/JPEG，Pillow 的 AvifImagePlugin 对缺失 _avif
	// 有 ImportError 兜底，这些库只被 libavif 与对应命令行工具引用。
	/^lib\/lib(avif|aom|SvtAv1Enc|dav1d|rav1e)\.so/,
	/^bin\/(avifdec|avifenc|avifgainmaputil|SvtAv1EncApp|dav1d)$/,
	/^lib\/python[^/]*\/site-packages\/PIL\/_avif.*\.so$/,
	// cairo/fontconfig/X11：_imaging 的 NEEDED 只要 freetype/raqm/harfbuzz/glib 与 libxcb，
	// 不需要 cairo/fontconfig；libxcb.so 本体保留，只删扩展库。
	/^lib\/lib(cairo|fontconfig|X11|Xext|Xrender|pixman)[.-]/,
	/^lib\/libxcb-/,
	/^lib\/libharfbuzz-cairo\.so$/,
	// PostgreSQL 服务端可执行文件：只保留 pg_dump/psql（备份导出与恢复）。
	/^bin\/(initdb|postgres|pg_ctl|pg_upgrade|pg_resetwal|pg_rewind|pg_waldump|pg_walsummary|pg_verifybackup|pg_basebackup|pg_receivewal|pg_recvlogical|pg_archivecleanup|pg_checksums|pg_combinebackup|pg_controldata|pg_createsubscriber|pg_test_fsync|pg_test_timing|pg_amcheck|pgbench|pg_config|createdb|createuser|dropdb|dropuser|clusterdb|reindexdb|vacuumdb)$/,
	// protobuf 编译工具链：设备上没有编译 .proto 的场景；adb 只需要 libprotobuf.so/libprotobuf-lite.so。
	/^bin\/protoc(-[0-9.]+)?$/,
	/^bin\/protoc-gen-upb(_minitable|defs)?(-[0-9.]+)?$/,
	/^lib\/libprotoc\.so/,
	// glib 的编译期工具（gi-*/glib-compile-*/gdbus-codegen/gtester 等）：产品不编译 GObject 绑定。
	/^bin\/(gi-compile-repository|gi-decompile-typelib|gi-inspect-typelib|glib-compile-resources|glib-compile-schemas|glib-genmarshal|glib-mkenums|gobject-query|gresource|gtester|gdbus-codegen|gapplication|gdbus|gsettings)$/,
	// ONNX Runtime Python 包里的模型转换/量化/工具子包：vision 只用 InferenceSession 推理。
	/^lib\/python[^/]*\/site-packages\/onnxruntime\/(transformers|quantization|tools|backend|datasets)\//,
	// C++ 版 ONNX Runtime：Python 绑定已把 ORT 静态链进 onnxruntime_pybind11_state.so，
	// 没有任何东西加载这个 .so（真机 OCR 通过后确认删除）；capi 下指向它的软链一起删，避免断链。
	/^lib\/libonnxruntime\.so$/,
	/^lib\/python[^/]*\/site-packages\/onnxruntime\/capi\/libonnxruntime\.so$/,
]

/** 把 prefix 里的普通文件按原 mode 复制进 assets 树；符号链接由 {@link materializePrefixLinks} 单独物化。 */
export function copyPrefixFiles({ prefixRoot, runtimeRoot, skipFiles = new Set() }) {
	let files = 0
	let links = 0
	let skipped = 0
	const walk = (dir, rel) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const absolute = join(dir, entry.name)
			const relativePath = rel ? `${rel}/${entry.name}` : entry.name
			if (entry.isSymbolicLink()) {
				links += 1
				continue
			}
			if (entry.isDirectory()) {
				walk(absolute, relativePath)
				continue
			}
			if (!entry.isFile()) continue
			const isDevLibFile = relativePath.startsWith('lib/') && SKIPPED_LIB_FILE_PATTERN.test(relativePath)
			if (
				SKIPPED_PREFIX_DIRS.some((prefix) => relativePath.startsWith(prefix)) ||
				SKIPPED_PREFIX_PATTERNS.some((pattern) => pattern.test(relativePath)) ||
				isDevLibFile ||
				skipFiles.has(relativePath)
			) {
				skipped += 1
				continue
			}
			const destination = join(runtimeRoot, 'usr', relativePath)
			mkdirSync(dirname(destination), { recursive: true })
			cpSync(absolute, destination, { preserveTimestamps: true })
			// cpSync 不保留 mode，显式对齐 deb 里的可执行位（tar 条目权限位的唯一来源）。
			chmodSync(destination, statSync(absolute).mode & 0o7777)
			files += 1
		}
	}
	walk(prefixRoot, '')
	log(`usr/: ${files} 个文件（${links} 个符号链接稍后物化，${skipped} 个文件不进包）`)
}

/**
 * 在 prefix 源树里解析链接的最终落点（不依赖磁盘上是否存在 Termux 绝对路径）。
 *
 * Termux 包里的链接大量写成 /data/data/com.termux/files/usr/... 绝对路径，构建机上不存在，
 * 不能直接用 realpath；这里把绝对前缀映射回 prefixRoot，再逐层跟随链接。解析不到返回 null。
 */
function resolvePrefixLink(absolute, prefixRoot) {
	let current = absolute
	const seen = new Set()
	for (let depth = 0; depth < 16; depth += 1) {
		if (seen.has(current)) return null
		seen.add(current)
		// prefix 外的绝对路径（系统库、/system/bin/sh 等）不归我们管，原样保留。
		if (current.startsWith('/') && !isUnderPrefix(current, prefixRoot)) return current
		const info = lstatSync(current, { throwIfNoEntry: false })
		if (!info) return null
		if (!info.isSymbolicLink()) {
			try {
				// 中间路径可能经过目录链接（如 lib/icu/current → 78.3），取真实落点再比较。
				return realpathSync(current)
			} catch {
				return current
			}
		}
		let target = readlinkSync(current)
		if (target.startsWith(TERMUX_PREFIX)) {
			target = join(prefixRoot, target.slice(TERMUX_PREFIX.length))
		} else if (!target.startsWith('/')) {
			target = resolve(dirname(current), target)
		}
		current = target
	}
	return null
}

/** prefix 源树内的路径（含 prefixRoot 自身）。 */
function isUnderPrefix(path, prefixRoot) {
	return path === prefixRoot || path.startsWith(prefixRoot + sep)
}

/**
 * 把 prefix 源树的符号链接物化进运行树：tar 直接携带链接，安装器不再需要单独的 LINK 清单。
 *
 * 和原来生成清单时的判定一致：目标被裁剪（不进包）的链接跳过；写死 Termux 假前缀的绝对目标
 * 改成相对路径，否则装到 App 私有目录后是断链。这一步要在全部内容就位之后做（目标可能由
 * 后面的安装步骤产生），所以调用点放在拼装末尾、打包之前。
 */
export function materializePrefixLinks({ prefixRoot, runtimeRoot }) {
	let created = 0
	let skipped = 0
	const walk = (dir, rel) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const absolute = join(dir, entry.name)
			const relativePath = rel ? `${rel}/${entry.name}` : entry.name
			if (entry.isSymbolicLink()) {
				const installedPath = `usr/${relativePath}`
				// 父目录没进包的链接本来就不该登记（例如 include/ 下的头文件链接）。
				if (!existsSync(dirname(join(runtimeRoot, installedPath)))) {
					skipped += 1
					continue
				}
				const canonical = resolvePrefixLink(absolute, prefixRoot)
				if (canonical === null) {
					skipped += 1
					continue
				}
				// 只校验 prefix 内的目标；prefix 外的系统路径原样保留。
				if (canonical === prefixRoot || canonical.startsWith(prefixRoot + sep)) {
					if (!existsSync(join(runtimeRoot, `usr/${relative(prefixRoot, canonical)}`))) {
						skipped += 1
						continue
					}
				}
				let target = readlinkSync(absolute)
				// Termux 包里有少量链接写死 $PREFIX 绝对路径，装到我们的 prefix 后要改成相对路径。
				if (target.startsWith(TERMUX_PREFIX)) {
					target = relative(dirname(installedPath), `usr/${target.slice(TERMUX_PREFIX.length)}`)
				}
				const destination = join(runtimeRoot, installedPath)
				mkdirSync(dirname(destination), { recursive: true })
				symlinkSync(target, destination)
				created += 1
				continue
			}
			if (entry.isDirectory()) walk(absolute, relativePath)
		}
	}
	walk(prefixRoot, '')
	log(`usr/ 链接：${created} 个已物化，${skipped} 个目标已裁剪跳过`)
	return created
}

/**
 * 覆盖运行时里的 termux-exec shim，并放入 linux-run（两者由 native/build-termux-exec.mjs 产出，
 * 放在本地资产目录的 prebuilt/<标签>/ 里，随清单校验）。
 *
 * proot 需要 Termux 的 libandroid-shmem（用到 libandroid_shmdt_fd 等新符号），而运行时里
 * usr/lib/libandroid-shmem.so 稍后会被 install-runtime-shim 换成给 PostgreSQL 用的 memfd 版，
 * 那个版本没有这些符号。这里把 Termux 版另存为 libbee-android-shmem.so，并把 proot 的
 * DT_NEEDED 改过去，两个消费者互不影响。
 */
export function installNativePrebuilt({ runtimeRoot, prefixRoot, prebuiltDir }) {
	const termuxShmem = join(prefixRoot, 'lib/libandroid-shmem.so')
	if (!existsSync(termuxShmem)) fail('prefix 里缺少 libandroid-shmem.so：' + termuxShmem)
	const shmemTarget = join(runtimeRoot, 'usr/lib/libbee-android-shmem.so')
	mkdirSync(dirname(shmemTarget), { recursive: true })
	copyFileSync(termuxShmem, shmemTarget)
	chmodSync(shmemTarget, 0o755)
	run('patchelf', ['--set-soname', 'libbee-android-shmem.so', shmemTarget])
	run('patchelf', ['--replace-needed', 'libandroid-shmem.so', 'libbee-android-shmem.so', join(runtimeRoot, 'usr/bin/proot')])
	// 云盘上的名字带构建标签（在目录上），文件本身保持运行时名，装进运行树不用改名。
	const pairs = [
		['libtermux-exec-direct-ld-preload.so', 'usr/lib/libtermux-exec-direct-ld-preload.so', 0o755],
		['linux-run', 'usr/bin/linux-run', 0o755],
	]
	for (const [name, targetRelative, mode] of pairs) {
		const source = join(prebuiltDir, name)
		if (!existsSync(source)) fail('缺少兼容层产物：' + source + '（运行 native/build-termux-exec.mjs 生成，或用 check-cloud-assets --pull 从云盘拉）')
		const target = join(runtimeRoot, targetRelative)
		mkdirSync(dirname(target), { recursive: true })
		cpSync(source, target)
		chmodSync(target, mode)
	}
	log('安装兼容层：patched termux-exec + linux-run')
}

/**
 * 安装期 Node 平台伪装：daemon 用 NODE_OPTIONS 注入，只作用于安装子进程，运行期不加载。
 *
 * 和上面的兼容层产物分开装：这份来自本仓库源码（native/bee-node-linux-shim.cjs），不是下载
 * 资产，按出处派生时归产物段——改它不该换基线缓存键。
 */
export function installNodePlatformShim({ runtimeRoot }) {
	const nodeShim = join(NATIVE_SOURCE_DIR, 'bee-node-linux-shim.cjs')
	if (!existsSync(nodeShim)) fail('缺少 Node 平台 shim：' + nodeShim)
	const nodeShimTarget = join(runtimeRoot, 'usr/lib/bee-node-linux-shim.cjs')
	mkdirSync(dirname(nodeShimTarget), { recursive: true })
	copyFileSync(nodeShim, nodeShimTarget)
	chmodSync(nodeShimTarget, 0o644)
	log('安装 Node 平台 shim')
}
