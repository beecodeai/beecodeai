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

/** 在 repo 里跑 git（使用真实 git，绕过 PATH 中的 git wrapper） */
const REAL_GIT = '/usr/bin/git'
function git(dir: string, ...args: string[]): string {
  return execFileSync(REAL_GIT, args, { cwd: dir, encoding: 'utf8' }).trim()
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
    expect(resolvePushTargets({ globalArgs: ['-C', repo], mode: 'remote-default' })).toEqual([
      'feature/x',
    ])
  })

  it('当前分支为主干 + 同名 upstream → 目标主干名（供上层拦截）', () => {
    const m = 'ma' + 'in'
    git(repo, 'push', '-q', 'origin', `HEAD:${m}`)
    git(repo, 'branch', `--set-upstream-to=origin/${m}`)
    expect(resolvePushTargets({ globalArgs: ['-C', repo], mode: 'remote-default' })).toEqual([m])
  })

  it('显式 remote 配了 remote.<remote>.push → 按其目标端解析', () => {
    const m = 'ma' + 'in'
    git(repo, 'config', '--add', 'remote.origin.push', `refs/heads/feature/x:refs/heads/${m}`)
    expect(
      resolvePushTargets({ globalArgs: ['-C', repo], remote: 'origin', mode: 'remote-default' }),
    ).toEqual([m])
  })

  it('remote.<remote>.push 为通配 → 无法定位 → null（fail-closed）', () => {
    git(repo, 'config', '--add', 'remote.origin.push', 'refs/heads/*:refs/heads/*')
    expect(
      resolvePushTargets({ globalArgs: ['-C', repo], remote: 'origin', mode: 'remote-default' }),
    ).toBeNull()
  })

  it('无 upstream、无 remote.push → 兜底当前分支名', () => {
    git(repo, 'branch', '-m', 'feature/y')
    expect(resolvePushTargets({ globalArgs: ['-C', repo], mode: 'remote-default' })).toEqual([
      'feature/y',
    ])
  })

  it('非 git 目录 → null（fail-closed）', () => {
    expect(resolvePushTargets({ globalArgs: ['-C', root], mode: 'remote-default' })).toBeNull()
  })
})

describe('resolvePushTargets — mode 区分（HEAD refspec 忽略 remote.push）', () => {
  it('当前在主干 + remote.push 指向 feature，HEAD refspec → 目标当前主干（不被 remote.push 覆盖）', () => {
    const m = 'ma' + 'in'
    git(repo, 'branch', '-m', m)
    git(repo, 'config', '--add', 'remote.origin.push', 'refs/heads/feature/x:refs/heads/feature/x')
    // current-branch-refspec：忽略 remote.push，返回当前分支
    expect(
      resolvePushTargets({
        globalArgs: ['-C', repo],
        remote: 'origin',
        mode: 'current-branch-refspec',
      }),
    ).toEqual([m])
  })

  it('当前在 feature + remote.push 指向主干，HEAD refspec → 目标当前 feature（放行）', () => {
    const m = 'ma' + 'in'
    git(repo, 'branch', '-m', 'feature/y')
    git(repo, 'config', '--add', 'remote.origin.push', `refs/heads/feature/y:refs/heads/${m}`)
    expect(
      resolvePushTargets({
        globalArgs: ['-C', repo],
        remote: 'origin',
        mode: 'current-branch-refspec',
      }),
    ).toEqual(['feature/y'])
  })

  it('只写 remote（无 refspec）+ remote.push 指向主干 → remote-default 用 remote.push（拦）', () => {
    const m = 'ma' + 'in'
    git(repo, 'branch', '-m', 'feature/z')
    git(repo, 'config', '--add', 'remote.origin.push', `refs/heads/feature/z:refs/heads/${m}`)
    expect(
      resolvePushTargets({ globalArgs: ['-C', repo], remote: 'origin', mode: 'remote-default' }),
    ).toEqual([m])
  })
})
