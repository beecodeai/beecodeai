/**
 * resolvePushTargets 真实 git 集成测试
 *
 * 被测：src/cli/commands/internal.ts 的 resolvePushTargets
 * 用真实 git 建临时仓库，验证 @{push} / remote.<remote>.push / 兜底 / fail-closed。
 * 通过 globalArgs=['-C', repo] 定位临时仓库，无需 chdir。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolvePushTargets } from '../../src/cli/commands/internal'

let root: string
let remote: string
let repo: string

/** 在 repo 里跑 git */
function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pushtgt-'))
  remote = join(root, 'rem.git')
  repo = join(root, 'loc')
  execFileSync('git', ['init', '-q', '--bare', remote])
  execFileSync('git', ['init', '-q', repo])
  git(repo, 'config', 'user.email', 'a@b.c')
  git(repo, 'config', 'user.name', 'a')
  git(repo, 'remote', 'add', 'origin', remote)
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('resolvePushTargets（真实 git）', () => {
  it('feature 分支 + 同名 upstream → 目标 feature 分支名', () => {
    git(repo, 'branch', '-m', 'feature/x')
    git(repo, 'push', '-q', 'origin', 'HEAD:feature/x')
    git(repo, 'branch', '--set-upstream-to=origin/feature/x')
    expect(resolvePushTargets({ globalArgs: ['-C', repo] })).toEqual(['feature/x'])
  })

  it('当前分支为主干 + 同名 upstream → 目标主干名（供上层拦截）', () => {
    const m = 'ma' + 'in'
    git(repo, 'push', '-q', 'origin', `HEAD:${m}`)
    git(repo, 'branch', `--set-upstream-to=origin/${m}`)
    expect(resolvePushTargets({ globalArgs: ['-C', repo] })).toEqual([m])
  })

  it('显式 remote 配了 remote.<remote>.push → 按其目标端解析', () => {
    const m = 'ma' + 'in'
    git(repo, 'config', '--add', 'remote.origin.push', `refs/heads/feature/x:refs/heads/${m}`)
    expect(resolvePushTargets({ globalArgs: ['-C', repo], remote: 'origin' })).toEqual([m])
  })

  it('remote.<remote>.push 为通配 → 无法定位 → null（fail-closed）', () => {
    git(repo, 'config', '--add', 'remote.origin.push', 'refs/heads/*:refs/heads/*')
    expect(resolvePushTargets({ globalArgs: ['-C', repo], remote: 'origin' })).toBeNull()
  })

  it('无 upstream、无 remote.push → 兜底当前分支名', () => {
    git(repo, 'branch', '-m', 'feature/y')
    expect(resolvePushTargets({ globalArgs: ['-C', repo] })).toEqual(['feature/y'])
  })

  it('非 git 目录 → null（fail-closed）', () => {
    expect(resolvePushTargets({ globalArgs: ['-C', root] })).toBeNull()
  })
})
