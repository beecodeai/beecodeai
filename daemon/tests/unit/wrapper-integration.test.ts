/**
 * wrapper 集成测试 — daemon/bin/{git,gh} wrapper 端到端行为
 *
 * 真实 spawn wrapper（经 beecodeai internal guard），用临时 PATH + fake 真实 git：
 * - 放行 → exec 到真实二进制（观察 fake git 输出标记），exit 0
 * - 拦截 → exit 126，stderr 有原因
 * - resolveRealBin 排除 BIN_DIR（不会 exec 到 wrapper 自身，无递归）
 *
 * 注：wrapper 调 `beecodeai internal guard` 会冷启动 tsx，单条较慢，故放宽超时。
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin')

let fakeRealDir: string
let testPath: string

/** fake 真实二进制：打印可识别标记 + 参数，exit 0 */
function putFakeReal(name: string): void {
  const p = join(fakeRealDir, name)
  writeFileSync(p, `#!/usr/bin/env bash\necho "FAKE_${name.toUpperCase()}_CALLED $*"\nexit 0\n`)
  chmodSync(p, 0o755)
}

/** 运行 wrapper（PATH = BIN_DIR : fakeReal : 系统），返回结果 */
function runWrapped(tool: string, args: string[]) {
  return spawnSync(join(BIN_DIR, tool), args, {
    encoding: 'utf8',
    env: { ...process.env, PATH: testPath },
    timeout: 30_000,
  })
}

beforeAll(() => {
  fakeRealDir = mkdtempSync(join(tmpdir(), 'wrap-real-'))
  putFakeReal('git')
  putFakeReal('gh')
  // BIN_DIR 在前（wrapper 生效）→ fakeRealDir（resolveRealBin 找真实二进制）→ 系统（bash/node/tsx）
  testPath = [BIN_DIR, fakeRealDir, process.env.PATH ?? ''].join(delimiter)
})

afterAll(() => {
  rmSync(fakeRealDir, { recursive: true, force: true })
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

  it('resolveRealBin 排除 BIN_DIR：exec 的是 fakeReal 而非 wrapper（无递归）', () => {
    // 若未排除 BIN_DIR，会 exec 回 wrapper 自身 → 死循环/超时；这里应正常返回 fake 标记
    const r = runWrapped('gh', ['pr', 'view'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('FAKE_GH_CALLED pr view')
  })
})
