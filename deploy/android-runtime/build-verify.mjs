/**
 * 构建后的守卫：运行树缺口/断链/可执行位/兼容层，以及打包归档与运行树的一致性。
 *
 * 这里的断言是发版前最后一道，任何不符都直接失败，不留到真机上。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fail, listFiles, log, run } from './build-common.mjs'
import { visionModels } from './build-lock.mjs'
import { verifyElfAlignment } from './build-elf.mjs'

/**
 * 必须存在的运行时可执行文件：少一个就说明归档或依赖没准备全。
 *
 * 注意：软链（如 `usr/bin/env` → coreutils）不在这个清单里——它由 `materializePrefixLinks`
 * 在构建期物化进运行树、随 tar 一起进包。这类条目在 `verifyRuntime` 里按真实链接断言
 * （见那里的 `env` 检查）。
 */
const REQUIRED_EXECUTABLES = [
	'usr/bin/node',
	'usr/bin/bun',
	'usr/bin/adb',
	'usr/bin/vision',
	'usr/bin/screen',
	'usr/bin/beanshell',
	'usr/bin/linux-run',
	'usr/bin/ccusage',
	// 备份导出用：保留 pg_dump/psql（来自 postgresql 包），只删「起 postgres 服务端」的路径。
	'usr/bin/pg_dump',
	'usr/bin/psql',
]

/** 必须存在、但不需要可执行位的运行时文件（搜索/Bun/宿主都是共享库，由受管进程 System.load）。 */
const REQUIRED_RUNTIME_FILES = [
	'usr/lib/libmeilisearch.so',
	'usr/lib/libbun.so',
	'usr/lib/libbunhost.so',
	// :database 的 bundle、wasm/data 资源与构建期种子。缺一个首启就起不来，构建阶段直接失败。
	'db/pglite-server.js',
	'db/pglite.wasm',
	'db/pglite.data',
	'db/initdb.wasm',
	'db/seed.tar.zst',
]

/** usr/bin/bun 现在是 launcher；Termux 的 88.8 MB bun 没被替换掉时用体积兜住。 */
const BUN_LAUNCHER_MAX_BYTES = 2 * 1024 * 1024

/**
 * 构建后的守卫：缺口文件、断链、可执行位、兼容层与工具链。
 */
export function verifyRuntime({ runtimeRoot, lock }) {
	const problems = []
	const tree = walkTreeEntries(runtimeRoot)

	const drizzleDir = join(runtimeRoot, 'server/drizzle')
	if (!existsSync(drizzleDir)) problems.push('server/drizzle 不存在')

	// 归档直接携带链接；逐条解析相对目标，断链在构建期就拦下来（绝对系统路径不归我们管）。
	for (const entry of tree) {
		if (entry.kind !== 'l') continue
		const absolute = join(runtimeRoot, entry.path)
		const target = readlinkSync(absolute)
		if (target.startsWith('/')) continue
		const resolved = resolve(dirname(absolute), target)
		let ok = existsSync(resolved)
		if (!ok) {
			try {
				ok = existsSync(realpathSync(resolved))
			} catch {
				ok = false
			}
		}
		if (!ok) problems.push(`符号链接目标不存在：${entry.path} -> ${target}`)
	}

	// ccusage 的 --timezone 需要 IANA 区域文件；TZDIR 指向这里，缺了会在报表里变成解析错误。
	for (const path of ['usr/share/zoneinfo/Asia/Shanghai', 'usr/share/zoneinfo/UTC']) {
		if (!existsSync(join(runtimeRoot, path))) problems.push('缺少时区数据：' + path)
	}

	for (const path of REQUIRED_EXECUTABLES) {
		const absolute = join(runtimeRoot, path)
		if (!existsSync(absolute)) problems.push(`缺少可执行文件：${path}`)
		else if ((statSync(absolute).mode & 0o111) === 0) problems.push(`文件不可执行：${path}`)
	}

	for (const path of REQUIRED_RUNTIME_FILES) {
		const absolute = join(runtimeRoot, path)
		if (!existsSync(absolute)) problems.push(`缺少运行时文件：${path}`)
		else if (statSync(absolute).size === 0) problems.push(`运行时文件为空：${path}`)
	}

	/*
	 * 种子 tar.zst 必须自带 PG_VERSION 与 global/pg_control：首启解包后先校验这两项再 rename，
	 * 包里缺了会在设备上报「种子不完整」。在构建期先拦，别让坏包流到设备。
	 */
	const seedArchive = join(runtimeRoot, 'db/seed.tar.zst')
	if (existsSync(seedArchive)) {
		const version = spawnSync('sh', ['-c', 'zstd -dc "$1" | tar -xOf - ./PG_VERSION', 'sh', seedArchive], {
			encoding: 'utf8',
		})
		const versionText = (version.stdout ?? '').trim()
		if (version.status !== 0 || versionText !== '18') {
			problems.push('db/seed.tar.zst 的 PG_VERSION 缺失或不是 18：' + versionText)
		}
		const listing = spawnSync('sh', ['-c', 'zstd -dc "$1" | tar -tvf - ./global/pg_control', 'sh', seedArchive], {
			encoding: 'utf8',
		})
		const controlLine = (listing.stdout ?? '').split('\n').find((item) => item.includes('global/pg_control'))
		const controlSize = controlLine === undefined ? 0 : Number(controlLine.trim().split(/\s+/)[2])
		if (listing.status !== 0 || !Number.isFinite(controlSize) || controlSize < 8192) {
			problems.push('db/seed.tar.zst 的 global/pg_control 缺失或过小')
		}
	}

	/*
	 * usr/bin/env 是 coreutils 的软链，安装后必须能从运行树解析到可执行文件；缺了所有
	 * `#!/usr/bin/env …` 脚本都会 bad interpreter。
	 */
	const envPath = join(runtimeRoot, 'usr/bin/env')
	if (!existsSync(envPath)) {
		problems.push('缺少 usr/bin/env（#!/usr/bin/env 脚本的解释器）')
	} else if ((statSync(envPath).mode & 0o111) === 0) {
		problems.push('usr/bin/env 不可执行')
	}

	// Pi 入口是运行树里的软链，必须解析到 Pi 自带的 cli.js。
	const piPath = join(runtimeRoot, 'usr/bin/pi')
	const piInfo = lstatSync(piPath, { throwIfNoEntry: false })
	if (!piInfo || !piInfo.isSymbolicLink()) {
		problems.push('usr/bin/pi 不是软链（Pi 入口必须是软链）')
	} else {
		const piTarget = readlinkSync(piPath)
		const piResolved = resolve(dirname(piPath), piTarget)
		let canonical = null
		try {
			canonical = realpathSync(piResolved)
		} catch {
			canonical = null
		}
		if (!existsSync(piResolved)) problems.push(`Pi 入口软链目标不存在：usr/bin/pi -> ${piTarget}`)
		else if (!canonical || !canonical.endsWith('/dist/bundle/cli.js')) {
			problems.push(`Pi 入口软链没有指向 cli.js：usr/bin/pi -> ${piTarget}`)
		}
	}

	// 兼容层：proot + loader、最小 glibc 运行库、补丁版 termux-exec、linux-run。
	for (const path of [
		'usr/bin/proot',
		'usr/libexec/proot/loader',
		'usr/lib/bee-sysroot/usr/lib/ld-linux-aarch64.so.1',
		'usr/lib/bee-sysroot/usr/lib/ld-musl-aarch64.so.1',
		'usr/lib/bee-sysroot/usr/lib/aarch64-linux-gnu/libc.so.6',
		'usr/lib/bee-sysroot/etc/nsswitch.conf',
		'usr/lib/bee-sysroot/usr/bin/bee-selfcheck',
		'usr/lib/bee-sysroot/etc/ssl/certs/ca-certificates.crt',
		'usr/lib/bee-sysroot/usr/lib/ssl/cert.pem',
	]) {
		if (!existsSync(join(runtimeRoot, path))) problems.push(`缺少兼容层文件：${path}`)
	}
	const shim = join(runtimeRoot, 'usr/lib/libtermux-exec-direct-ld-preload.so')
	if (!existsSync(shim)) {
		problems.push('缺少兼容层 shim：usr/lib/libtermux-exec-direct-ld-preload.so')
	} else if (!readFileSync(shim).includes('bee-exec')) {
		problems.push('termux-exec shim 不是补丁版本（缺 bee-exec 标记）')
	}
	const nodeShim = join(runtimeRoot, 'usr/lib/bee-node-linux-shim.cjs')
	if (!existsSync(nodeShim)) {
		problems.push('缺少安装期 Node 平台 shim：usr/lib/bee-node-linux-shim.cjs')
	} else if (!readFileSync(nodeShim, 'utf8').includes("value: 'linux'")) {
		problems.push('Node 平台 shim 内容不对（没把 platform 改成 linux）')
	}
	if (!existsSync(join(runtimeRoot, 'usr/lib/libtalloc.so.2'))) {
		problems.push('缺少 proot 依赖库：usr/lib/libtalloc.so.2')
	}
	// proot 直接加载 Termux 的 libandroid-shmem.so（不再改名成 libbee-*）；deb 升级把它改名或
	// 裁掉时，真机上第一条外部程序命令才会失败，这里提前拦住。
	checkElfNeeded({ runtimeRoot, executable: 'usr/bin/proot', problems })

	for (const model of visionModels(lock)) {
		const absolute = join(runtimeRoot, 'usr/share/vision/models', model.file)
		if (!existsSync(absolute)) problems.push(`缺少模型：usr/share/vision/models/${model.file}`)
		else if (statSync(absolute).size !== model.size) problems.push(`模型大小不符：${model.file}`)
	}

	if (!existsSync(join(runtimeRoot, 'usr/bin/bunx'))) {
		problems.push('缺少 usr/bin/bunx（Bun 按 argv[0] 结尾判断 bunx）')
	}
	const bunPath = join(runtimeRoot, 'usr/bin/bun')
	if (!existsSync(bunPath)) problems.push('缺少 usr/bin/bun（libbun launcher）')
	else {
		const bunSize = statSync(bunPath).size
		if (bunSize >= BUN_LAUNCHER_MAX_BYTES) {
			problems.push(`usr/bin/bun 有 ${bunSize} 字节：Termux 的 bun 没被 launcher 替换掉`)
		}
	}

	// 手机服务端版 Agent 的首批工具链（44613）：缺任何一个，手机上都干不了活。
	// 符号链接（npm/python3/pip）现在就在运行树里，existsSync 会跟随链接判目标。
	// 内置技能：SKILL.md 是入口，参考文档由 Agent 按需加载；缺一个都算打包漏文件。
	for (const path of [
		'skills/android-runtime/SKILL.md',
		'skills/android-script/SKILL.md',
		'skills/android-browser/SKILL.md',
		'skills/android-device-control/SKILL.md',
		'skills/android-device-control/references/device-control.md',
		'skills/android-device-control/scripts/adb-device.sh',
		'skills/android-device-control/scripts/type-text.sh',
		'skills/android-device-control/references/install.md',
		'skills/android-dev/SKILL.md',
		'skills/android-dev/scripts/env.sh',
		'skills/android-dev/scripts/build-native-apk.sh',
		'skills/android-dev/scripts/build-capacitor-apk.sh',
		'skills/rust-dev/SKILL.md',
		'skills/go-dev/SKILL.md',
	]) {
		if (!existsSync(join(runtimeRoot, path))) problems.push(`缺少内置技能文件：${path}`)
	}

	for (const required of [
		'usr/bin/npm',
		'usr/bin/python3',
		'usr/bin/pip',
		'usr/bin/ssh',
		'usr/bin/gh',
		'usr/bin/dig',
		'usr/bin/browser',
		'usr/bin/screen',
		'usr/bin/beanshell',
	]) {
		if (!existsSync(join(runtimeRoot, required))) {
			problems.push(`缺少必需工具：${required}`)
		}
	}
	// 动态链接的程序缺库时，构建期看不出来、真机执行才失败；这里确认依赖库都在运行树里。
	checkElfNeeded({ runtimeRoot, executable: 'usr/bin/adb', problems })

	problems.push(...verifyElfAlignment({ root: runtimeRoot }))

	if (problems.length > 0) {
		fail([`运行时产物校验失败：${runtimeRoot}`, ...problems.map((p) => `  - ${p}`)].join('\n'))
	}
	log(`校验通过：运行树 ${tree.length} 个条目，迁移 ${listFiles(drizzleDir).length} 个`)
	return { entries: tree.length }
}

function readElfNeeded(path) {
	const output = spawnSync('readelf', ['-d', path], { encoding: 'utf8' })
	if (output.status !== 0) return []
	return [...output.stdout.matchAll(/\((?:NEEDED)\).*?\[(.*?)\]/g)].map((m) => m[1])
}

/**
 * 动态链接的可执行文件：NEEDED 的库必须能在 usr/lib 或系统库里解析。
 *
 * 缺库时 available() 仍为 true、构建也不报错，只有真执行才失败；所以构建期至少确认依赖都在。
 */
function checkElfNeeded({ runtimeRoot, executable, problems }) {
	const absolute = join(runtimeRoot, executable)
	if (!existsSync(absolute)) return
	const present = new Set(readdirSync(join(runtimeRoot, 'usr/lib')))
	const systemLibs = new Set(['libc.so', 'liblog.so', 'libdl.so', 'libm.so', 'libz.so', 'libandroid.so', 'libstdc++.so'])
	for (const name of readElfNeeded(absolute)) {
		if (present.has(name) || systemLibs.has(name)) continue
		// 版本化 soname 是运行树里的软链（例如 libz.so.1 -> libz.so.1.3.2），existsSync 已跟随。
		if (existsSync(join(runtimeRoot, 'usr/lib', name))) continue
		problems.push(`${executable} 依赖的库不在运行时里：${name}`)
	}
}

/** 遍历运行树，返回相对路径与条目类型（f 文件 / d 目录 / l 链接）。 */
export function walkTreeEntries(root) {
	const output = []
	const walk = (dir, rel) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const absolute = join(dir, entry.name)
			const relativePath = rel ? `${rel}/${entry.name}` : entry.name
			if (entry.isSymbolicLink()) {
				output.push({ path: relativePath, kind: 'l' })
			} else if (entry.isDirectory()) {
				output.push({ path: relativePath, kind: 'd' })
				walk(absolute, relativePath)
			} else if (entry.isFile()) {
				output.push({ path: relativePath, kind: 'f' })
			}
		}
	}
	walk(root, '')
	return output
}

/** 打包后核对归档与运行树：名称集合和条目类型数量都必须一致，防止漏打/多打。 */
export function verifyPackedArchive({ runtimeRoot, tarPath }) {
	const env = { ...process.env, LC_ALL: 'C' }
	const listed = spawnSync('tar', ['-tf', tarPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env })
	if (listed.status !== 0) fail(`读取 tar 失败：${listed.stderr ?? ''}`)
	const archived = new Set(
		listed.stdout
			.split('\n')
			.filter((line) => line && line !== '.' && line !== './')
			.map((line) => line.replace(/^\.\//, '').replace(/\/$/, '')),
	)
	// integrity.json 单独作为 APK 资产，不进归档（安装器也不需要它）。
	const tree = walkTreeEntries(runtimeRoot).filter((entry) => entry.path !== 'integrity.json')
	const expected = new Set(tree.map((entry) => entry.path))
	const problems = []
	const missing = [...expected].filter((path) => !archived.has(path))
	const extra = [...archived].filter((path) => !expected.has(path))
	if (missing.length > 0) problems.push(`归档缺 ${missing.length} 个条目：${missing.slice(0, 5).join('、')}`)
	if (extra.length > 0) problems.push(`归档多 ${extra.length} 个条目：${extra.slice(0, 5).join('、')}`)
	const detailed = spawnSync('tar', ['-tvf', tarPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env })
	if (detailed.status !== 0) {
		problems.push(`读取 tar 详情失败：${detailed.stderr ?? ''}`)
	} else {
		const counts = { '-': 0, d: 0, l: 0 }
		for (const line of detailed.stdout.split('\n')) {
			// tar 的 "./" 根条目不属于运行树内容，跳过。
			if (!line || line.endsWith(' ./')) continue
			if (line[0] in counts) counts[line[0]] += 1
		}
		const expectedCounts = { '-': 0, d: 0, l: 0 }
		for (const entry of tree) expectedCounts[entry.kind === 'f' ? '-' : entry.kind] += 1
		for (const [kind, label] of [['-', '文件'], ['d', '目录'], ['l', '链接']]) {
			if (counts[kind] !== expectedCounts[kind]) {
				problems.push(`归档${label}数 ${counts[kind]} 与运行树 ${expectedCounts[kind]} 不一致`)
			}
		}
	}
	if (problems.length > 0) fail(['运行时归档与运行树不一致：', ...problems.map((p) => `  - ${p}`)].join('\n'))
	return tree.length
}
