/**
 * wrapper 集成测试 — 渲染后 guard wrapper 端到端行为
 *
 * 用临时 fake 真实二进制 + 渲染后 wrapper 测试：
 * - 非危险命令 → 直接 exec bake 的真实二进制（无缓存文件）
 * - 危险命令 → beecodeai internal guard → resolveRealBin → exec
 * - 拦截 → exit 126，stderr 有原因
 *
 * 注：push 路径会冷启动 tsx，单条较慢，故放宽超时。
 */
import { spawnSync } from 'node:child_process'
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
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderGuardWrappers } from '../../src/services/real-bin'

const BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin')

let fakeRealDir: string
let otherWrapperDir: string
let wrappersDir: string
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

/** 运行渲染后的 wrapper（PATH = wrappersDir : BIN_DIR : otherWrapperDir : fakeReal : 系统），返回结果 */
function runWrapped(tool: string, args: string[], timeout = 30_000) {
  const env = { ...process.env, PATH: testPath }
  delete env.BEECODEAI_TASK_ID
  delete env.BEECODEAI_AGENT_ID
  return spawnSync(join(wrappersDir, tool), args, {
    encoding: 'utf8',
    cwd: fakeRealDir,
    env,
    timeout,
  })
}

beforeAll(() => {
  fakeRealDir = mkdtempSync(join(tmpdir(), 'wrap-real-'))
  otherWrapperDir = mkdtempSync(join(tmpdir(), 'wrap-other-'))
  wrappersDir = mkdtempSync(join(tmpdir(), 'wrap-gen-'))

  putFakeReal('git')
  putFakeReal('gh')
  putGuardWrapper(otherWrapperDir, 'git') // 另一个 daemon 实例的 git wrapper

  // 渲染 guard wrapper 到临时目录（bake 真实路径）
  testPath = [wrappersDir, BIN_DIR, otherWrapperDir, fakeRealDir, process.env.PATH ?? ''].join(
    delimiter,
  )
  renderGuardWrappers({ wrappersDir, pathEnv: testPath })
})

afterAll(() => {
  rmSync(fakeRealDir, { recursive: true, force: true })
  rmSync(otherWrapperDir, { recursive: true, force: true })
  rmSync(wrappersDir, { recursive: true, force: true })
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
    expect(r.stderr.trim()).not.toBe('')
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

  it('多 wrapper PATH 场景：渲染后 wrapper 直接 exec baked 路径，不受其他 wrapper 影响', () => {
    // PATH = [wrappersDir, BIN_DIR, otherWrapperDir, fakeRealDir, ...]
    // 渲染后 wrapper 内 bake 了 fakeRealDir/git，直接 exec，不查 PATH 不调 resolveRealBin
    const r = runWrapped('git', ['status'], 10_000)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('FAKE_GIT_CALLED status')
  })

  it('WRAPPERS_DIR wrapper 缺失时 PATH 降级到 BIN_DIR stub → exit 127（fail-closed）', () => {
    // 删除 git 渲染产物，验证 stub 兜底
    const gitWrapper = join(wrappersDir, 'git')
    const saved = existsSync(gitWrapper) ? readFileSync(gitWrapper, 'utf8') : null
    if (saved) rmSync(gitWrapper)

    try {
      // 通过 PATH 查找 git（非直接路径），验证 stub 兜底
      const r = spawnSync('git', ['status'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: testPath },
        timeout: 10_000,
      })
      expect(r.status).toBe(127)
      expect(r.stderr).toContain('not available')
    } finally {
      if (saved) {
        mkdirSync(wrappersDir, { recursive: true })
        writeFileSync(gitWrapper, saved, { mode: 0o755 })
      }
    }
  })
})
