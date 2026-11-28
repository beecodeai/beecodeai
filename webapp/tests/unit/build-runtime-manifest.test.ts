import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// 构建脚本是 .mjs，没有类型声明；这里只验证 manifest 生成规则。
// @ts-expect-error - plain ESM build script
import { collectManifestEntries } from '../../scripts/build-runtime-manifest.mjs'

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'runtime-manifest-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function makeRuntime() {
  const runtime = join(root, 'runtime')
  mkdirSync(join(runtime, 'usr/bin'), { recursive: true })
  mkdirSync(join(runtime, 'usr/lib'), { recursive: true })
  mkdirSync(join(runtime, 'pi/node_modules'), { recursive: true })
  writeFileSync(join(runtime, 'usr/bin/node'), '')
  writeFileSync(join(runtime, 'usr/lib/libz.so.1.3.2'), '')
  writeFileSync(join(runtime, 'pi/node_modules/pkg.json'), '{}')
  writeFileSync(join(runtime, 'pi/node_modules/.package-lock.json'), '{}')
  chmodSync(join(runtime, 'usr/bin/node'), 0o755)
  return runtime
}

function makePrefix() {
  const prefix = join(root, 'prefix')
  mkdirSync(join(prefix, 'bin'), { recursive: true })
  mkdirSync(join(prefix, 'lib'), { recursive: true })
  mkdirSync(join(prefix, 'bin/.hidden'), { recursive: true })
  // prefix 源树里必须有链接目标：manifest 现在按 prefix 真实落点判断装完是否还成立。
  writeFileSync(join(prefix, 'bin/node'), '')
  writeFileSync(join(prefix, 'lib/libz.so.1.3.2'), '')
  symlinkSync('node', join(prefix, 'bin/npm'))
  symlinkSync('libz.so.1.3.2', join(prefix, 'lib/libz.so.1'))
  symlinkSync('/data/data/com.termux/files/usr/bin/node', join(prefix, 'bin/abs-node'))
  symlinkSync('node', join(prefix, 'bin/.hidden/tool'))
  return prefix
}

describe('collectManifestEntries', () => {
  it('lists regular files with executable flag', () => {
    const entries = collectManifestEntries({ runtimeRoot: makeRuntime(), prefixRoot: makePrefix() })
    expect(entries).toContain('usr/bin/node\t1')
    expect(entries).toContain('usr/lib/libz.so.1.3.2\t0')
  })

  it('rebuilds symlinks from the prefix tree and keeps relative targets', () => {
    const entries = collectManifestEntries({ runtimeRoot: makeRuntime(), prefixRoot: makePrefix() })
    expect(entries).toContain('LINK:usr/bin/npm\tnode')
    expect(entries).toContain('LINK:usr/lib/libz.so.1\tlibz.so.1.3.2')
  })

  it('rewrites Termux absolute targets to relative paths', () => {
    const entries = collectManifestEntries({ runtimeRoot: makeRuntime(), prefixRoot: makePrefix() })
    expect(entries).toContain('LINK:usr/bin/abs-node\tnode')
  })

  it('skips dot paths that aapt does not package', () => {
    const entries = collectManifestEntries({ runtimeRoot: makeRuntime(), prefixRoot: makePrefix() })
    expect(entries.some((entry) => entry.includes('/.hidden/'))).toBe(false)
    expect(entries.some((entry) => entry.includes('.package-lock.json'))).toBe(false)
  })

  it('drops links whose target was pruned from the runtime (e.g. git-shell)', () => {
    const runtime = makeRuntime()
    const prefix = makePrefix()
    mkdirSync(join(prefix, 'libexec/git-core'), { recursive: true })
    writeFileSync(join(prefix, 'bin/git'), '')
    writeFileSync(join(prefix, 'bin/git-shell'), '')
    symlinkSync('../../bin/git-shell', join(prefix, 'libexec/git-core/git-shell'))
    mkdirSync(join(runtime, 'usr/libexec/git-core'), { recursive: true })
    writeFileSync(join(runtime, 'usr/bin/git'), '')
    // bin/git-shell 被拼装阶段跳过：指向它的链接不能进 manifest，否则 verifyRuntime 直接失败。
    const entries = collectManifestEntries({ runtimeRoot: runtime, prefixRoot: prefix })
    expect(entries.some((entry) => entry.startsWith('LINK:usr/libexec/git-core/git-shell'))).toBe(
      false,
    )
  })

  it('keeps absolute links that point outside the prefix (system binaries)', () => {
    const runtime = makeRuntime()
    const prefix = makePrefix()
    // 构建机上没有 /system/bin/sh：这类系统路径不能当成"目标被裁剪"而剔除。
    symlinkSync('/system/bin/sh', join(prefix, 'bin/sh'))
    const entries = collectManifestEntries({ runtimeRoot: runtime, prefixRoot: prefix })
    expect(entries).toContain('LINK:usr/bin/sh\t/system/bin/sh')
  })

  it('keeps links to directories that still exist in the runtime', () => {
    const runtime = makeRuntime()
    const prefix = makePrefix()
    mkdirSync(join(prefix, 'lib/icu/78.3'), { recursive: true })
    writeFileSync(join(prefix, 'lib/icu/78.3/pkgdata.inc'), '')
    symlinkSync('78.3', join(prefix, 'lib/icu/current'))
    symlinkSync('current/pkgdata.inc', join(prefix, 'lib/icu/pkgdata.inc'))
    mkdirSync(join(runtime, 'usr/lib/icu/78.3'), { recursive: true })
    writeFileSync(join(runtime, 'usr/lib/icu/78.3/pkgdata.inc'), '')
    const entries = collectManifestEntries({ runtimeRoot: runtime, prefixRoot: prefix })
    expect(entries).toContain('LINK:usr/lib/icu/current\t78.3')
    expect(entries).toContain('LINK:usr/lib/icu/pkgdata.inc\tcurrent/pkgdata.inc')
  })

  it('skips links whose parent directory is missing in the runtime assets', () => {
    const runtime = makeRuntime()
    rmSync(join(runtime, 'usr/bin'), { recursive: true, force: true })
    const entries = collectManifestEntries({ runtimeRoot: runtime, prefixRoot: makePrefix() })
    expect(entries.some((entry) => entry.startsWith('LINK:usr/bin/'))).toBe(false)
  })
})
