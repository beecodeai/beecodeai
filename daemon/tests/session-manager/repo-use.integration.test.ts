/**
 * repo use 集成测试：使用 file:// 风格的本地 origin 验证按需克隆。
 * 覆盖：成功且可读、重复调用幂等、只读引用不执行 init.sh。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoUseParams } from '../../src/session-manager/session-manager-contract'

const REAL_GIT = '/usr/bin/git'
function gitExec(cwd: string, ...args: string[]): void {
  execFileSync(REAL_GIT, args, { cwd, stdio: 'pipe' })
}

const ORIGINAL_ENV = vi.hoisted(() => {
  const original = { env: process.env.BEECODEAI_ENV, dir: process.env.BEECODEAI_DIR }
  process.env.BEECODEAI_ENV = 'dev'
  process.env.BEECODEAI_DIR = `${process.cwd()}/tmp/vitest-repo-use-dir`
  return original
})

import { materializeRepoUse } from '../../src/session-manager/session-composition'

afterAll(() => {
  rmSync(process.env.BEECODEAI_DIR ?? '', { recursive: true, force: true })
  // 恢复本文件改动前的进程环境，避免同 worker 后续测试受影响。
  for (const [key, value] of [
    ['BEECODEAI_ENV', ORIGINAL_ENV.env],
    ['BEECODEAI_DIR', ORIGINAL_ENV.dir],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('materializeRepoUse — git / builtin_gitea 按需物化', () => {
  const taskId = 4242
  let tempBase: string
  let originRepo: string
  let repoId: number

  beforeEach(() => {
    tempBase = mkdtempSync(join(tmpdir(), 'beecodeai-repo-use-'))
    originRepo = join(tempBase, 'origin.git')
    repoId = 900000 + Math.floor(Math.random() * 100000)
    mkdirSync(originRepo, { recursive: true })
    gitExec(originRepo, 'init', '--bare')
    const work = join(tempBase, 'work')
    mkdirSync(join(work, '.beecodeai'), { recursive: true })
    gitExec(work, 'init')
    gitExec(work, 'branch', '-M', 'main')
    gitExec(work, 'config', 'user.email', 'test@test.com')
    gitExec(work, 'config', 'user.name', 'Test')
    writeFileSync(join(work, 'app.txt'), 'v1')
    // init.sh 若被执行会写 sentinel；只读引用必须不执行。
    writeFileSync(join(work, '.beecodeai', 'init.sh'), 'touch "$PWD/INIT_RAN"\n')
    gitExec(work, 'add', '.')
    gitExec(work, 'commit', '-m', 'initial')
    gitExec(work, 'remote', 'add', 'origin', originRepo)
    gitExec(work, 'push', 'origin', 'main')
  })

  afterEach(() => {
    rmSync(tempBase, { recursive: true, force: true })
  })

  const params = (): RepoUseParams => ({
    repoId,
    name: 'shared-sdk',
    repoType: 'git',
    gitUrl: originRepo,
    branch: 'main',
    localPath: null,
    computerId: null,
  })

  it('克隆成功、路径可读，且重复调用幂等', async () => {
    const first = await materializeRepoUse(taskId, params(), 42)
    expect(first.repoId).toBe(repoId)
    expect(first.name).toBe('shared-sdk')
    expect(first.path.endsWith(join('referenced-repos', String(repoId)))).toBe(true)
    expect(existsSync(join(first.path, '.git'))).toBe(true)
    expect(readFileSync(join(first.path, 'app.txt'), 'utf8')).toBe('v1')

    const second = await materializeRepoUse(taskId, params(), 42)
    expect(second.path).toBe(first.path)
  })

  it('只读引用不执行 init.sh', async () => {
    const result = await materializeRepoUse(taskId, params(), 42)
    expect(existsSync(join(result.path, 'INIT_RAN'))).toBe(false)
  })

  it('builtin_gitea 与 git 一样克隆，且不执行 init.sh', async () => {
    const result = await materializeRepoUse(taskId, { ...params(), repoType: 'builtin_gitea' }, 42)
    expect(result.path.endsWith(join('referenced-repos', String(repoId)))).toBe(true)
    expect(existsSync(join(result.path, '.git'))).toBe(true)
    expect(readFileSync(join(result.path, 'app.txt'), 'utf8')).toBe('v1')
    expect(existsSync(join(result.path, 'INIT_RAN'))).toBe(false)
  })
})
