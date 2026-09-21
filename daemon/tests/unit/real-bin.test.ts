/**
 * resolveRealBin & renderGuardWrappers 单测
 *
 * 被测：src/services/real-bin.ts
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { renderGuardWrappers, resolveRealBin } from '../../src/services/real-bin'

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
    `#!/usr/bin/env bash\n# beecodeai command guard wrapper\nREAL="$(beecodeai __internal guard ${name} -- "$@")" || exit $?\nexec "$REAL" "$@"\n`,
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

  it('多 wrapper 共存时跳过所有 guard wrapper，返回真实二进制', () => {
    putGuardWrapper(binDir, 'git')
    putGuardWrapper(otherBinDir, 'git')
    const realGit = putExecutable(realDir, 'git')

    const pathEnv = [binDir, otherBinDir, realDir].join(delimiter)
    const resolved = resolveRealBin('git', { binDir, pathEnv })
    expect(resolved).toBe(realGit)
  })

  it('合法脚本（不含 guard sentinel）不被误杀', () => {
    putGuardWrapper(binDir, 'gh')
    const legitScript = putExecutable(otherBinDir, 'gh')

    const pathEnv = [binDir, otherBinDir].join(delimiter)
    const resolved = resolveRealBin('gh', { binDir, pathEnv })
    expect(resolved).toBe(legitScript)
  })

  it('所有候选都是 guard wrapper → 返回 null', () => {
    putGuardWrapper(binDir, 'git')
    putGuardWrapper(otherBinDir, 'git')

    const pathEnv = [binDir, otherBinDir].join(delimiter)
    expect(resolveRealBin('git', { binDir, pathEnv })).toBeNull()
  })

  it('所有目录被排除 → 返回 null，不调用 which（防止退化为查 CWD）', () => {
    const pathEnv = [binDir].join(delimiter)
    expect(resolveRealBin('git', { binDir, pathEnv })).toBeNull()
  })

  it('排除调用方指定的 session wrapper 目录（非 sentinel）', () => {
    // 模拟 session wrapper 目录中不含 sentinel 的普通 git 脚本
    const tempWrappersDir = join(root, 'wrappers')
    mkdirSync(tempWrappersDir)
    putExecutable(tempWrappersDir, 'git') // 不含 sentinel
    const realGit = putExecutable(realDir, 'git')
    // PATH: tempWrappersDir → binDir → realDir
    const pathEnv = [tempWrappersDir, binDir, realDir].join(delimiter)

    // 注入 wrappersDir 让 resolveRealBin 排除 tempWrappersDir
    const resolved = resolveRealBin('git', { binDir, pathEnv, wrappersDir: tempWrappersDir })
    // 即使 fakeGit 不含 sentinel，也应被常量排除跳过 → 返回 realGit
    expect(resolved).toBe(realGit)
  })
})

describe('renderGuardWrappers platform contract', () => {
  it('renders regular owner-only bash wrappers on macOS without context files or symlinks', () => {
    const wrappersDir = join(root, 'wrappers')
    for (const tool of ['git', 'gh', 'glab', 'mcporter']) putExecutable(realDir, tool)

    renderGuardWrappers({
      wrappersDir,
      pathEnv: realDir,
      cliContext: { executable: '/Applications/BeeCodeAI/beecodeai' },
      platform: 'darwin',
    })

    expect(statSync(wrappersDir).mode & 0o777).toBe(0o700)
    expect(existsSync(join(wrappersDir, '.session-context'))).toBe(false)
    for (const wrapper of ['beecodeai', 'git', 'gh', 'glab', 'mcporter']) {
      const wrapperPath = join(wrappersDir, wrapper)
      expect(lstatSync(wrapperPath).isSymbolicLink()).toBe(false)
      expect(statSync(wrapperPath).mode & 0o111).not.toBe(0)
    }
  })

  it('does not create a wrapper directory on Windows where Guard is unsupported', () => {
    const wrappersDir = join(root, 'windows-wrappers')

    renderGuardWrappers({
      wrappersDir,
      pathEnv: realDir,
      cliContext: { executable: 'C:\\BeeCodeAI\\beecodeai.exe' },
      platform: 'win32',
    })

    expect(existsSync(wrappersDir)).toBe(false)
  })
})

describe('renderGuardWrappers', () => {
  it('渲染 guard wrapper 到指定目录，内容包含真实路径且可执行', () => {
    const wrappersDir = join(root, 'wrappers')
    putGuardWrapper(binDir, 'git')
    putGuardWrapper(binDir, 'gh')
    const realGit = putExecutable(realDir, 'git')
    const realGh = putExecutable(realDir, 'gh')
    const pathEnv = [binDir, realDir].join(delimiter)

    renderGuardWrappers({ wrappersDir, pathEnv })

    // git wrapper 内容包含真实路径
    expect(existsSync(join(wrappersDir, 'git'))).toBe(true)
    const gitContent = readFileSync(join(wrappersDir, 'git'), 'utf8')
    expect(gitContent).toMatch(/^#!\/usr\/bin\/env bash\n/)
    expect(gitContent).toContain(realGit)
    expect(gitContent).toContain('beecodeai __internal guard git')

    // gh wrapper 内容包含真实路径
    expect(existsSync(join(wrappersDir, 'gh'))).toBe(true)
    const ghContent = readFileSync(join(wrappersDir, 'gh'), 'utf8')
    expect(ghContent).toContain(realGh)
  })

  it('工具不存在时渲染 fail-closed wrapper', () => {
    const wrappersDir = join(root, 'wrappers')
    const pathEnv = [binDir, realDir].join(delimiter)

    renderGuardWrappers({ wrappersDir, pathEnv })

    for (const tool of ['git', 'gh', 'glab', 'mcporter', 'tea']) {
      const wrapper = readFileSync(join(wrappersDir, tool), 'utf8')
      expect(wrapper).toContain(`guard: ${tool} is not available`)
      expect(wrapper).toContain('exit 127')
    }
  })

  it('不把 guard wrapper 路径 bake 进渲染产物', () => {
    const wrappersDir = join(root, 'wrappers')
    putGuardWrapper(binDir, 'git')
    putGuardWrapper(otherBinDir, 'git')
    const pathEnv = [binDir, otherBinDir].join(delimiter)

    renderGuardWrappers({ wrappersDir, pathEnv })

    const wrapper = readFileSync(join(wrappersDir, 'git'), 'utf8')
    expect(wrapper).toContain('guard: git is not available')
  })

  it('多 wrapper 共存时渲染真实路径而非任何 wrapper', () => {
    const wrappersDir = join(root, 'wrappers')
    putGuardWrapper(binDir, 'gh')
    putGuardWrapper(otherBinDir, 'gh')
    const realGh = putExecutable(realDir, 'gh')
    const pathEnv = [binDir, otherBinDir, realDir].join(delimiter)

    renderGuardWrappers({ wrappersDir, pathEnv })

    expect(existsSync(join(wrappersDir, 'gh'))).toBe(true)
    expect(readFileSync(join(wrappersDir, 'gh'), 'utf8')).toContain(realGh)
  })

  it('目录不存在时自动创建', () => {
    const wrappersDir = join(root, 'wrappers', 'sub')
    putGuardWrapper(binDir, 'git')
    const realGit = putExecutable(realDir, 'git')
    const pathEnv = [binDir, realDir].join(delimiter)

    renderGuardWrappers({ wrappersDir, pathEnv })

    expect(existsSync(join(wrappersDir, 'git'))).toBe(true)
    expect(readFileSync(join(wrappersDir, 'git'), 'utf8')).toContain(realGit)
  })

  it('渲染 tea wrapper：含真实 tea 路径与 guard sentinel', () => {
    const wrappersDir = join(root, 'wrappers-tea')
    const realTea = putExecutable(realDir, 'tea')
    const pathEnv = [binDir, realDir].join(delimiter)

    renderGuardWrappers({ wrappersDir, pathEnv })

    const content = readFileSync(join(wrappersDir, 'tea'), 'utf8')
    expect(content).toContain(realTea)
    expect(content).toContain('beecodeai __internal guard tea')
    expect(content).toContain('m|me|mer|merg|merge')
  })
})
