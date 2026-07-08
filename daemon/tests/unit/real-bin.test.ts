/**
 * resolveRealBin 单测 — 用 which 查真实二进制，排除 wrapper 所在 BIN_DIR，避免递归
 *
 * 被测：src/services/real-bin.ts 的 resolveRealBin(tool, { binDir, pathEnv })
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveRealBin } from '../../src/services/real-bin'

let root: string
let binDir: string
let realDir: string

function putExecutable(dir: string, name: string): string {
  const p = join(dir, name)
  writeFileSync(p, '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(p, 0o755)
  return p
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'realbin-'))
  binDir = join(root, 'bin') // 模拟 daemon/bin（wrapper 所在）
  realDir = join(root, 'usr-bin') // 模拟真实二进制目录
  mkdirSync(binDir)
  mkdirSync(realDir)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('resolveRealBin', () => {
  it('排除 BIN_DIR，返回真实二进制路径（即使 BIN_DIR 在 PATH 更靠前）', () => {
    putExecutable(binDir, 'git') // wrapper
    const realGit = putExecutable(realDir, 'git') // 真实 git
    const pathEnv = [binDir, realDir].join(delimiter)

    const resolved = resolveRealBin('git', { binDir, pathEnv })
    expect(resolved).toBe(realGit)
    expect(resolved).not.toBe(join(binDir, 'git'))
  })

  it('工具只存在于 BIN_DIR（会递归）→ 返回 null，不返回 wrapper', () => {
    putExecutable(binDir, 'git')
    const pathEnv = [binDir, realDir].join(delimiter)
    expect(resolveRealBin('git', { binDir, pathEnv })).toBeNull()
  })

  it('PATH 中任何目录都没有该工具 → 返回 null', () => {
    const pathEnv = [binDir, realDir].join(delimiter)
    expect(resolveRealBin('git', { binDir, pathEnv })).toBeNull()
  })

  it('BIN_DIR 排除基于 realpath，不依赖字符串相等', () => {
    // pathEnv 用带 /. 的等价路径引用 binDir，realpath 后仍应被排除
    putExecutable(binDir, 'gh')
    const realGh = putExecutable(realDir, 'gh')
    const binDirAlias = join(binDir, '.') // 等价路径
    const pathEnv = [binDirAlias, realDir].join(delimiter)

    expect(resolveRealBin('gh', { binDir, pathEnv })).toBe(realGh)
  })
})
