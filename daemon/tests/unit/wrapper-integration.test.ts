/**
 * wrapper 集成测试 — daemon/bin/{git,gh} wrapper 端到端行为
 *
 * 用临时 fake 真实二进制 + 缓存文件测试 wrapper 的快速路径和 guard 路径：
 * - 非危险命令 → 读缓存 exec 真实二进制（<1ms，不走 Node.js）
 * - 危险命令 → beecodeai internal guard → resolveRealBin → exec
 * - 拦截 → exit 126，stderr 有原因
 *
 * 注：push 路径会冷启动 tsx，单条较慢，故放宽超时。
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin')

let fakeRealDir: string
let otherWrapperDir: string
let testPath: string

/** fake 真实二进制：打印可识别标记 + 参数，exit 0 */
function putFakeReal(name: string): void {
  const p = join(fakeRealDir, name)
  writeFileSync(p, `#!/usr/bin/env bash\necho "FAKE_${name.toUpperCase()}_CALLED $*"\nexit 0\n`)
  chmodSync(p, 0o755)
}

/** 创建 guard wrapper 脚本（含 sentinel，模拟另一个 daemon 实例的 wrapper） */
function putGuardWrapper(dir: string, name: string): void {
  const p = join(dir, name)
  writeFileSync(
    p,
    `#!/usr/bin/env bash\n# guard wrapper for ${name}\nREAL="$(beecodeai internal guard ${name} -- "$@")" || exit $?\nexec "$REAL" "$@"\n`,
  )
  chmodSync(p, 0o755)
}

/** 写入 wrapper 快速路径缓存文件 */
function putCacheFile(tool: string, realPath: string): void {
  writeFileSync(join(BIN_DIR, `.real-${tool}`), `${realPath}\n`)
}

/** 运行 wrapper（PATH = BIN_DIR : otherWrapperDir : fakeReal : 系统），返回结果 */
function runWrapped(tool: string, args: string[], timeout = 30_000) {
  return spawnSync(join(BIN_DIR, tool), args, {
    encoding: 'utf8',
    env: { ...process.env, PATH: testPath },
    timeout,
  })
}

beforeAll(() => {
  fakeRealDir = mkdtempSync(join(tmpdir(), 'wrap-real-'))
  otherWrapperDir = mkdtempSync(join(tmpdir(), 'wrap-other-'))
  putFakeReal('git')
  putFakeReal('gh')
  putGuardWrapper(otherWrapperDir, 'git') // 另一个 daemon 实例的 git wrapper
  // 写入缓存文件供 wrapper 快速路径使用
  putCacheFile('git', join(fakeRealDir, 'git'))
  putCacheFile('gh', join(fakeRealDir, 'gh'))
  putCacheFile('glab', join(fakeRealDir, 'gh')) // glab → fake gh (测试用)
  putCacheFile('mcporter', join(fakeRealDir, 'gh')) // mcporter → fake gh
  // BIN_DIR(当前wrapper) → otherWrapperDir(另一个wrapper，含sentinel) → fakeRealDir(真实) → 系统
  testPath = [BIN_DIR, otherWrapperDir, fakeRealDir, process.env.PATH ?? ''].join(delimiter)
})

afterAll(() => {
  rmSync(fakeRealDir, { recursive: true, force: true })
  rmSync(otherWrapperDir, { recursive: true, force: true })
  // 清理测试写入的 .real-* 缓存文件（否则会残留指向已删临时目录的路径）
  for (const t of ['git', 'gh', 'glab', 'mcporter']) {
    const f = join(BIN_DIR, `.real-${t}`)
    try {
      rmSync(f)
    } catch {
      /* 可能已被测试删除 */
    }
  }
})

describe('wrapper 集成', () => {
  it('放行命令 exec 到真实二进制（非 wrapper 自身）', () => {
    const r = runWrapped('git', ['status'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('FAKE_GIT_CALLED status')
  })

  it('放行 git push 到特性分支 → exec 真实 git', () => {
    const r = runWrapped('git', ['push', 'origin', 'feature/x'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('FAKE_GIT_CALLED push origin feature/x')
  })

  it('拦截 git push origin main → exit 126，stderr 有原因，不 exec 真实 git', () => {
    const r = runWrapped('git', ['push', 'origin', 'main'])
    expect(r.status).toBe(126)
    expect(r.stderr).toContain('主分支')
    expect(r.stdout).not.toContain('FAKE_GIT_CALLED')
  })

  it('拦截 git push --all origin（静态高危）→ exit 126', () => {
    const r = runWrapped('git', ['push', '--all', 'origin'])
    expect(r.status).toBe(126)
    expect(r.stdout).not.toContain('FAKE_GIT_CALLED')
  })

  it('非 merge gh 命令走快速路径 exec 到 fakeReal', () => {
    const r = runWrapped('gh', ['pr', 'view'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('FAKE_GH_CALLED pr view')
  })

  it('多 wrapper PATH 场景：快速路径通过缓存 exec 真实二进制，不受其他 wrapper 影响', () => {
    // PATH = [BIN_DIR, otherWrapperDir, fakeRealDir, ...]
    // 快速路径读 bin/.real-git（指向 fakeRealDir/git），不查 PATH 不调 resolveRealBin
    // 即使 PATH 中有其他 daemon 的 wrapper，也不会导致递归
    const r = runWrapped('git', ['status'], 10_000) // 10s 超时兜底
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('FAKE_GIT_CALLED status')
  })

  it('缓存缺失 → exit 127，stderr 报 missing', () => {
    // 临时删除缓存文件，验证 wrapper 不静默吞错
    const cacheFile = join(BIN_DIR, '.real-git')
    const existed = existsSync(cacheFile)
    if (existed) rmSync(cacheFile)

    try {
      const r = runWrapped('git', ['status'])
      expect(r.status).toBe(127)
      expect(r.stderr).toContain('missing')
    } finally {
      // 恢复缓存（供后续用例使用）
      if (existed) putCacheFile('git', join(fakeRealDir, 'git'))
    }
  })
})
