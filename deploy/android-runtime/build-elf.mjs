/**
 * ELF 检查与 RUNPATH 重写。
 *
 * 16 KB 页设备要求 LOAD 段按 0x4000 对齐；RUNPATH 要同时满足原生执行与 proot 内
 * 被绑到任意 guest 路径两种情况，所以 bionic 追加假前缀兜底、非 bionic 只写 $ORIGIN。
 */

import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fail, log } from './build-common.mjs'

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46])

/** 只读到程序头表为止，避免为了判断类型把几百 MB 的文件整个读进内存。 */
function readAt(path, position, length) {
	const buffer = Buffer.alloc(length)
	const fd = openSync(path, 'r')
	try {
		const read = readSync(fd, buffer, 0, length, position)
		return buffer.subarray(0, read)
	} finally {
		closeSync(fd)
	}
}

/** 是否有 PT_DYNAMIC：静态链接的 ELF（例如 proot 的 loader）没有 .dynamic，patchelf 会直接报错。 */
function hasDynamicSegment(path) {
	const header = readAt(path, 0, 64)
	if (header.length < 64) return false
	const phoff = Number(header.readBigUInt64LE(32))
	const phentsize = header.readUInt16LE(54)
	const phnum = header.readUInt16LE(56)
	if (phoff === 0 || phentsize < 56 || phnum === 0) return false
	const table = readAt(path, phoff, Math.min(phnum, 64) * phentsize)
	for (let index = 0; index < phnum; index++) {
		const offset = index * phentsize
		if (offset + 4 > table.length) break
		if (table.readUInt32LE(offset) === 2) return true
	}
	return false
}

function isElf(path) {
	let fd
	try {
		fd = readFileSync(path).subarray(0, 4)
	} catch {
		return false
	}
	return fd.equals(ELF_MAGIC)
}

/**
 * 16 KB 页设备要求原生程序 LOAD 段按 0x4000 对齐；4 KB 对齐的 .so/可执行文件在
 * 这类设备上会被 linker 拒绝加载（不是装不上）。构建期全量扫描，防同类回退。
 */
export const ELF_PAGE_ALIGNMENT = 0x4000

/**
 * 允许清单只放这两个：它们不参与启动/不加载，改不了也别让扫描误报。
 * - libandroid-spawn.so：只有 named（BIND 工具）用，产品不跑；
 * - pi 的 linux-x64/*.node：x64 预编译产物，arm64 设备不会加载。
 */
export const ELF_ALIGNMENT_ALLOWLIST = [
  /^usr\/lib\/libandroid-spawn\.so$/,
  /^pi\/node_modules\/.+\/prebuilds\/linux-x64\/.+\.node$/,
]

/** 读 ELF 的 LOAD 段对齐值；不是 ELF 返回 null。用头 64 字节 + program header 定位，不整文件读。 */
export function readElfLoadAligns(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    const header = Buffer.alloc(64)
    if (readSync(fd, header, 0, 64, 0) < 64) return null
    if (!header.subarray(0, 4).equals(ELF_MAGIC)) return null
    // 只检查 64 位小端 ELF：32 位制品（如 proot 的 loader32）在 arm64 设备上不加载；
    // ET_REL（.o 目标文件）没有 LOAD 段，也不参与加载。
    if (header[4] !== 2 || header[5] !== 1) return null
    if (header.readUInt16LE(16) === 1) return null
    const phoff = Number(header.readBigUInt64LE(32))
    const phentsize = header.readUInt16LE(54)
    const phnum = header.readUInt16LE(56)
    if (phentsize < 56 || phnum === 0) return []
    const ph = Buffer.alloc(phentsize)
    const aligns = []
    for (let index = 0; index < phnum; index += 1) {
      if (readSync(fd, ph, 0, phentsize, phoff + index * phentsize) < phentsize) break
      if (ph.readUInt32LE(0) !== 1) continue
      aligns.push(Number(ph.readBigUInt64LE(48)))
    }
    return aligns
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** 扫一棵树里的所有 ELF，返回没对齐的问题（相对路径 + 实际对齐值）。 */
export function verifyElfAlignment({ root, allowlist = ELF_ALIGNMENT_ALLOWLIST }) {
  const problems = []
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const relPath = rel ? rel + '/' + entry.name : entry.name
      const absolute = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(absolute, relPath)
        continue
      }
      if (!entry.isFile()) continue
      const aligns = readElfLoadAligns(absolute)
      if (aligns === null) continue
      if (allowlist.some((pattern) => pattern.test(relPath))) continue
      if (aligns.length === 0) {
        problems.push('ELF 没有解析到 LOAD 段：' + relPath)
        continue
      }
      const bad = aligns.filter((align) => align < ELF_PAGE_ALIGNMENT)
      if (bad.length > 0) {
        problems.push(
          'ELF 没有 16 KB 对齐：' + relPath + '（' + bad.map((align) => '0x' + align.toString(16)).join(', ') + '）',
        )
      }
    }
  }
  walk(root, '')
  return problems
}

/** 解包 bootstrap 到临时目录后做同样的对齐扫描（bootstrap 里有 bash/apt/dpkg 等）。 */
export function verifyBootstrapAlignment({ zipPath }) {
  const temp = mkdtempSync(join(tmpdir(), 'bee-bootstrap-align-'))
  try {
    const result = spawnSync('unzip', ['-q', '-o', zipPath, '-d', temp], { encoding: 'utf8' })
    if (result.status !== 0) {
      return ['无法解包 bootstrap 做对齐检查：' + (result.stderr ?? '').trim()]
    }
    return verifyElfAlignment({ root: temp, allowlist: [] }).map((problem) =>
      problem.replace(/^ELF /, 'bootstrap ELF '),
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

/**

 * Termux 前缀被搬进 App 私有目录后，二进制的 RUNPATH 不能再用编译期的
 * `/data/data/com.termux/files/usr/lib`（宿主上不存在），改成 `$ORIGIN` 相对路径。
 *
 * 但 `$ORIGIN` 只在「程序在 guest 里的位置就是它真实位置」时成立。兼容层会把个别 bionic
 * 二进制绑到 guest 的 FHS 路径上（`<core>/bin/env` → `/usr/bin/env`，`…/bin/bash` → `/bin/bash`），
 * 而 `env` 又是 coreutils 的软链——proot 按 bind 源的真实文件反查，**整个 coreutils 在 guest 里
 * 的身份都会变成 /usr/bin/env**，于是 `$ORIGIN/../lib` 落到 sysroot 的 `/usr/lib`（只有 Debian
 * glibc 库），bionic 的 `libandroid-support.so` 找不到，`ls`/`cat`/`npm` 一起报
 * `CANNOT LINK EXECUTABLE`。
 *
 * 所以给 **bionic** 二进制追加一条假前缀兜底：原生执行时 `$ORIGIN` 第一顺位命中、行为不变；
 * 在 proot 里被摆到任意 guest 路径时，兜底由 proot 翻译到当前跑法的真实前缀（外部跑法 → 视图前缀 lib（优先用户前缀；缺失回退核心）、
 * 用户前缀跑法 → 用户前缀 lib、Termux 根 → rootfs lib）。
 *
 * 非 bionic（glibc/musl）**不能**加这条：它们会去假前缀里找到 bionic 的 `libz`/`libcrypto`，
 * 变成另一种加载错误。判不出或两边都命中时直接失败，不猜。
 */
const GUEST_LIB_FALLBACK = '/data/data/com.termux/files/usr/lib'

/** bionic 的正标记。只按单一特征判会漏：libicudata 既没有 android note 也没有 NEEDED，只有假前缀 RUNPATH。 */
const BIONIC_NEEDED = new Set(['libc.so', 'libdl.so', 'libm.so', 'libandroid-support.so', 'libc++_shared.so', 'liblog.so'])

const BIONIC_INTERP = new Set(['/system/bin/linker64', '/system/bin/linker'])

/** 外来 Linux 的正标记（Debian glibc / musl）。 */
const FOREIGN_NEEDED = new Set(['libc.so.6', 'libc.musl-aarch64.so.1'])

const FOREIGN_INTERP = new Set(['/lib/ld-linux-aarch64.so.1', '/lib/ld-musl-aarch64.so.1'])

function align4(value) {
	return (value + 3) & ~3
}

/**
 * 读 ELF 里与「怎么加载」有关的信息：interp、NEEDED、RUNPATH/RPATH、是否带 Android note。
 * 只读程序头表、动态段和必要的字符串表，不整文件读（node 这类几十 MB 的二进制）。
 * 非 64 位小端返回 { bits: 0 }，由调用方按「不支持」处理。
 */
export function readElfDynamicInfo(path) {
	let fd
	try {
		fd = openSync(path, 'r')
		const header = Buffer.alloc(64)
		if (readSync(fd, header, 0, 64, 0) < 64) return null
		if (!header.subarray(0, 4).equals(ELF_MAGIC)) return null
		if (header[4] !== 2 || header[5] !== 1) {
			return { bits: 0, interp: '', needed: [], runpath: '', hasAndroidNote: false }
		}
		const phoff = Number(header.readBigUInt64LE(32))
		const phentsize = header.readUInt16LE(54)
		const phnum = header.readUInt16LE(56)
		if (phentsize < 56 || phnum === 0) return null
		const ph = Buffer.alloc(phentsize)
		const loads = []
		const dynamicSegments = []
		const noteSegments = []
		let interp = ''
		for (let index = 0; index < phnum; index += 1) {
			if (readSync(fd, ph, 0, phentsize, phoff + index * phentsize) < phentsize) break
			const type = ph.readUInt32LE(0)
			const offset = Number(ph.readBigUInt64LE(8))
			const vaddr = Number(ph.readBigUInt64LE(16))
			const filesz = Number(ph.readBigUInt64LE(32))
			if (type === 1) loads.push({ offset, vaddr, filesz })
			else if (type === 2) dynamicSegments.push({ offset, filesz })
			else if (type === 4) noteSegments.push({ offset, filesz })
			else if (type === 3 && filesz > 0 && filesz <= 4096) {
				const buffer = readAt(path, offset, filesz)
				interp = buffer.toString('utf8').replace(/\0+$/, '')
			}
		}

		const neededOffsets = []
		let runpathOffset = null
		let strtabAddress = 0
		let strtabSize = 0
		for (const segment of dynamicSegments) {
			const count = Math.min(Math.floor(segment.filesz / 16), 4096)
			if (count <= 0) continue
			const buffer = readAt(path, segment.offset, count * 16)
			for (let at = 0; at + 16 <= buffer.length; at += 16) {
				const tag = Number(buffer.readBigInt64LE(at))
				const value = Number(buffer.readBigUInt64LE(at + 8))
				if (tag === 0) break
				if (tag === 1) neededOffsets.push(value)
				else if ((tag === 29 || tag === 15) && runpathOffset === null) runpathOffset = value
				else if (tag === 5) strtabAddress = value
				else if (tag === 10) strtabSize = value
			}
		}

		let strings = Buffer.alloc(0)
		const strtabLoad = loads.find(
			(load) => strtabAddress >= load.vaddr && strtabAddress < load.vaddr + Math.max(load.filesz, 1),
		)
		if (strtabLoad !== undefined && strtabSize > 0 && strtabSize <= 4 * 1024 * 1024) {
			const fileOffset = strtabAddress - strtabLoad.vaddr + strtabLoad.offset
			strings = readAt(path, fileOffset, strtabSize)
		}
		const stringAt = (offset) => {
			if (offset === null || offset < 0 || offset >= strings.length) return ''
			const end = strings.indexOf(0, offset)
			return strings.toString('utf8', offset, end === -1 ? strings.length : end)
		}

		let hasAndroidNote = false
		for (const segment of noteSegments) {
			const buffer = readAt(path, segment.offset, Math.min(segment.filesz, 64 * 1024))
			let at = 0
			while (at + 12 <= buffer.length) {
				const namesz = buffer.readUInt32LE(at)
				const descsz = buffer.readUInt32LE(at + 4)
				const nameStart = at + 12
				const nameEnd = nameStart + namesz
				if (namesz === 0 || nameEnd > buffer.length) break
				if (buffer.toString('utf8', nameStart, nameEnd).replace(/\0+$/, '') === 'Android') hasAndroidNote = true
				at = nameStart + align4(namesz) + align4(descsz)
			}
		}

		return {
			bits: 64,
			interp,
			needed: neededOffsets.map((offset) => stringAt(offset)).filter((name) => name !== ''),
			runpath: stringAt(runpathOffset),
			hasAndroidNote,
		}
	} catch {
		return null
	} finally {
		if (fd !== undefined) closeSync(fd)
	}
}

/** 按正标记判定 ELF 属于 bionic 还是外来 glibc/musl；两边都命中或都不命中都算判不出。 */
export function classifyElf(info) {
	const bionic = []
	const foreign = []
	if (BIONIC_INTERP.has(info.interp)) bionic.push('interp:' + info.interp)
	if (info.hasAndroidNote) bionic.push('android-note')
	if (info.needed.some((name) => BIONIC_NEEDED.has(name))) bionic.push('needed')
	if (info.runpath.includes('/data/data/com.termux/files/usr')) bionic.push('runpath:fake-prefix')
	if (FOREIGN_INTERP.has(info.interp)) foreign.push('interp:' + info.interp)
	if (info.needed.some((name) => FOREIGN_NEEDED.has(name))) foreign.push('needed')
	if (bionic.length > 0 && foreign.length > 0) return { kind: 'ambiguous', bionic, foreign }
	if (bionic.length > 0) return { kind: 'bionic', bionic, foreign }
	if (foreign.length > 0) return { kind: 'foreign', bionic, foreign }
	return { kind: 'unknown', bionic, foreign }
}

/**
 * 重写核心前缀里每个 ELF 的 RUNPATH，并逐条回读断言（不抽检）。
 *
 * 为什么逐条断言：这是「原生能跑 / proot 里也能跑」的唯一不变量。以前只写 `$ORIGIN`，
 * 一旦某个二进制被摆到 guest 外来路径就整类挂；现在 bionic 带兜底、非 bionic 不带，
 * 任何一条与期望不符都在构建期失败，不留到真机上。
 */
export function patchElfRpaths({ runtimeRoot }) {
	const libDir = join(runtimeRoot, 'usr/lib')
	const counts = { bionic: 0, foreign: 0, skipped: 0 }
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const absolute = join(dir, entry.name)
			if (entry.isDirectory()) {
				walk(absolute)
				continue
			}
			if (!entry.isFile()) continue
			if (!isElf(absolute)) continue
			// 只处理可执行文件（ET_EXEC）与共享库（ET_DYN）：.o 这类 ET_REL 没有 RUNPATH，
			// patchelf 会报 wrong ELF type（python 的 config 目录里就有）。
			const header = readFileSync(absolute).subarray(0, 18)
			const elfType = header.readUInt16LE(16)
			if (elfType !== 2 && elfType !== 3) {
				counts.skipped += 1
				continue
			}
			if (!hasDynamicSegment(absolute)) {
				// 静态链接（proot 的 loader 就是这种）：没有 .dynamic，patchelf 无从下手。
				counts.skipped += 1
				continue
			}
			const info = readElfDynamicInfo(absolute)
			if (info === null) fail(`无法解析 ELF 头：${absolute}`)
			if (info.bits !== 64) fail(`只支持 64 位小端 ELF，遇到不支持的制品：${absolute}`)
			const verdict = classifyElf(info)
			if (verdict.kind !== 'bionic' && verdict.kind !== 'foreign') {
				fail(
					`无法判定 ELF 是 bionic 还是 glibc/musl（${verdict.kind}）：${absolute}\n` +
						`  interp=${info.interp || '<none>'}\n` +
						`  needed=${info.needed.join(',') || '<none>'}\n` +
						`  runpath=${info.runpath || '<none>'}\n` +
						`  命中 bionic=[${verdict.bionic.join(', ')}] foreign=[${verdict.foreign.join(', ')}]`,
				)
			}
			const rel = relative(dirname(absolute), libDir)
			const origin = rel === '' ? '$ORIGIN' : `$ORIGIN/${rel.split('\\').join('/')}`
			const rpath = verdict.kind === 'bionic' ? `${origin}:${GUEST_LIB_FALLBACK}` : origin
			const result = spawnSync('patchelf', ['--set-rpath', rpath, absolute], { encoding: 'utf8' })
			if (result.error) throw result.error
			if (result.status !== 0) fail(`patchelf 失败：${absolute}\n${result.stderr}`)
			const printed = spawnSync('patchelf', ['--print-rpath', absolute], { encoding: 'utf8' })
			if (printed.error) throw printed.error
			if (printed.status !== 0) fail(`patchelf --print-rpath 失败：${absolute}\n${printed.stderr}`)
			const actual = printed.stdout.trim()
			if (actual !== rpath) {
				fail(`RUNPATH 与期望不符：${absolute}\n  期望 ${rpath}\n  实际 ${actual}`)
			}
			counts[verdict.kind] += 1
		}
	}
	walk(join(runtimeRoot, 'usr'))
	log(
		`patchelf: 重写 ${counts.bionic + counts.foreign} 个 ELF 的 RUNPATH` +
			`（bionic ${counts.bionic} 带假前缀兜底、非 bionic ${counts.foreign}、跳过 ${counts.skipped}）`,
	)
}
