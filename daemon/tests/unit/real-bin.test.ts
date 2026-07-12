/**
 * resolveRealBin 单测 — 排除所有 beecodeai guard wrapper，避免递归
 *
 * 被测：src/services/real-bin.ts 的 resolveRealBin(tool, { binDir, pathEnv })
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveRealBin, writeRealBinCache } from '../../src/services/real-bin'

let root: string
let binDir: string
let realDir: string
let otherBinDir: string

/** 创建普通可执行脚本（不含 guard sentinel，模拟真实二进制或合法脚本） */
function putExecutable(dir: string, name: string): string {
  const p = join(dir, name)
  writeFileSync(p, '#!/usr/bin/env bash\nexit 0\n')
  chmodSync(p, 0o755)
  return p
}

/** 创建 guard wrapper 脚本（含 sentinel，模拟另一个 daemon 实例的 wrapper） */
function putGuardWrapper(dir: string, name: string): string {
  const p = join(dir, name)
  writeFileSync(
    p,
    `#!/usr/bin/env bash\n# beecodeai command guard wrapper\nREAL="$(beecodeai internal guard ${name} -- "$@")" || exit $?\nexec "$REAL" "$@"\n`,
  )
  chmodSync(p, 0o755)
  return p
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'realbin-'))
  binDir = join(root, 'bin') // 当前 daemon/bin（当前 BIN_DIR）
  otherBinDir = join(root, 'other-bin') // 另一个 daemon 实例的 bin/
  realDir = join(root, 'usr-bin') // 真实二进制目录
  mkdirSync(binDir)
  mkdirSync(otherBinDir)
  mkdirSync(realDir)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('resolveRealBin', () => {
  it('排除 BIN_DIR，返回真实二进制路径（即使 BIN_DIR 在 PATH 更靠前）', () => {
    putExecutable(binDir, 'git')
    const realGit = putExecutable(realDir, 'git')
    const pathEnv = [binDir, realDir].join(delimiter)

    const resolved = resolveRealBin('git', { binDir, pathEnv })
    expect(resolved).toBe(realGit)
  })

  it('工具只存在于 BIN_DIR（是 wrapper 会递归）→ 返回 null', () => {
    putExecutable(binDir, 'git')
    const pathEnv = [binDir, realDir].join(delimiter)
    expect(resolveRealBin('git', { binDir, pathEnv })).toBeNull()
  })

  it('PATH 中任何目录都没有该工具 → 返回 null', () => {
    const pathEnv = [binDir, realDir].join(delimiter)
    expect(resolveRealBin('git', { binDir, pathEnv })).toBeNull()
  })

  it('BIN_DIR 排除基于 realpath，不依赖字符串相等', () => {
    putExecutable(binDir, 'gh')
    const realGh = putExecutable(realDir, 'gh')
    const binDirAlias = join(binDir, '.')
    const pathEnv = [binDirAlias, realDir].join(delimiter)

    expect(resolveRealBin('gh', { binDir, pathEnv })).toBe(realGh)
  })

  // === 新增：多 wrapper 共存场景 ===

  it('多 wrapper 共存时跳过所有 guard wrapper，返回真实二进制', () => {
    putGuardWrapper(binDir, 'git') // 当前 BIN_DIR wrapper（含 sentinel）
    putGuardWrapper(otherBinDir, 'git') // 另一个 daemon 实例的 wrapper（含 sentinel）
    const realGit = putExecutable(realDir, 'git') // 真实 git（不含 sentinel）

    const pathEnv = [binDir, otherBinDir, realDir].join(delimiter)
    const resolved = resolveRealBin('git', { binDir, pathEnv })
    expect(resolved).toBe(realGit)
  })

  it('合法脚本（不含 guard sentinel）不被误杀', () => {
    putGuardWrapper(binDir, 'gh') // guard wrapper（含 sentinel）
    const legitScript = putExecutable(otherBinDir, 'gh') // 合法脚本（不含 sentinel）

    // gh 不在 BIN_DIR 排除范围内（BIN_DIR 里是 git 的 wrapper，gh 在 otherBinDir）
    const pathEnv = [binDir, otherBinDir].join(delimiter)
    // gh 在 binDir 中如果是 guard wrapper → 跳过；otherBinDir 中是合法脚本 → 返回
    const resolved = resolveRealBin('gh', { binDir, pathEnv })
    expect(resolved).toBe(legitScript)
  })

  it('所有候选都是 guard wrapper → 返回 null', () => {
    putGuardWrapper(binDir, 'git')
    putGuardWrapper(otherBinDir, 'git')
    // 没有真实 git

    const pathEnv = [binDir, otherBinDir].join(delimiter)
    expect(resolveRealBin('git', { binDir, pathEnv })).toBeNull()
  })

  it('所有目录被排除 → 返回 null，不调用 which（防止退化为查 CWD）', () => {
    // 不创建任何可执行文件，所有目录里都没有该工具
    const pathEnv = [binDir].join(delimiter)
    expect(resolveRealBin('git', { binDir, pathEnv })).toBeNull()
  })
})

describe('writeRealBinCache', () => {
  it('将真实二进制路径写入 .real-{tool} 缓存文件', () => {
    const cacheDir = join(root, 'cache-bin')
    mkdirSync(cacheDir)
    // binDir 放 wrapper，realDir 放真实二进制
    putGuardWrapper(binDir, 'git')
    putGuardWrapper(binDir, 'gh')
    const realGit = putExecutable(realDir, 'git')
    const realGh = putExecutable(realDir, 'gh')
    const pathEnv = [binDir, realDir].join(delimiter)

    writeRealBinCache({ binDir: cacheDir, pathEnv })

    // 验证缓存文件内容
    expect(existsSync(`${cacheDir}/.real-git`)).toBe(true)
    expect(readFileSync(`${cacheDir}/.real-git`, 'utf8').trim()).toBe(realGit)
    expect(existsSync(`${cacheDir}/.real-gh`)).toBe(true)
    expect(readFileSync(`${cacheDir}/.real-gh`, 'utf8').trim()).toBe(realGh)
  })

  it('工具不存在时不写缓存文件', () => {
    const cacheDir = join(root, 'cache-bin2')
    mkdirSync(cacheDir)
    const pathEnv = [binDir, realDir].join(delimiter)
    // 任何工具都不存在于 pathEnv 中

    writeRealBinCache({ binDir: cacheDir, pathEnv })

    // 四个工具的缓存都不应存在
    expect(existsSync(`${cacheDir}/.real-git`)).toBe(false)
    expect(existsSync(`${cacheDir}/.real-gh`)).toBe(false)
    expect(existsSync(`${cacheDir}/.real-glab`)).toBe(false)
    expect(existsSync(`${cacheDir}/.real-mcporter`)).toBe(false)
  })

  it('不把 guard wrapper 路径写入缓存', () => {
    const cacheDir = join(root, 'cache-bin3')
    mkdirSync(cacheDir)
    // 所有目录都只有 wrapper，没有真实二进制
    putGuardWrapper(binDir, 'git')
    putGuardWrapper(otherBinDir, 'git')
    const pathEnv = [binDir, otherBinDir].join(delimiter)

    writeRealBinCache({ binDir: cacheDir, pathEnv })

    // resolveRealBin 返回 null（全是 wrapper），不应写缓存
    expect(existsSync(`${cacheDir}/.real-git`)).toBe(false)
  })

  it('多 wrapper 共存时写入真实路径而非任何 wrapper', () => {
    const cacheDir = join(root, 'cache-bin4')
    mkdirSync(cacheDir)
    putGuardWrapper(binDir, 'gh')
    putGuardWrapper(otherBinDir, 'gh') // 另一个 daemon 实例的 wrapper
    const realGh = putExecutable(realDir, 'gh')
    const pathEnv = [binDir, otherBinDir, realDir].join(delimiter)

    writeRealBinCache({ binDir: cacheDir, pathEnv })

    expect(existsSync(`${cacheDir}/.real-gh`)).toBe(true)
    expect(readFileSync(`${cacheDir}/.real-gh`, 'utf8').trim()).toBe(realGh)
  })
})
