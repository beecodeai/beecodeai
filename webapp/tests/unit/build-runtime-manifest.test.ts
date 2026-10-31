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

  it('skips links whose parent directory is missing in the runtime assets', () => {
    const runtime = makeRuntime()
    rmSync(join(runtime, 'usr/bin'), { recursive: true, force: true })
    const entries = collectManifestEntries({ runtimeRoot: runtime, prefixRoot: makePrefix() })
    expect(entries.some((entry) => entry.startsWith('LINK:usr/bin/'))).toBe(false)
  })
})
