/**
 * getGitInfo 测试 — 读取工作目录的 Git 信息
 *
 * 使用真实临时 git 仓库测试，避免 mock execSync。
 */

import { execSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { getGitInfo } from '../../src/handlers/git-status.js'

const tmpDir = join(import.meta.dirname, '../../tmp/git-status-test')

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true })
  execSync('git init', { cwd: dir })
  execSync('git config user.email test@test.com', { cwd: dir })
  execSync('git config user.name test', { cwd: dir })
}

function makeCommit(dir: string, msg: string) {
  execSync(`git commit --allow-empty -m "${msg}"`, { cwd: dir })
}

describe('getGitInfo', () => {
  it('非 git 目录返回 undefined', () => {
    const nonGitDir = join(tmpDir, 'non-git')
    mkdirSync(nonGitDir, { recursive: true })
    expect(getGitInfo(nonGitDir)).toBeUndefined()
  })

  it('不存在的目录返回 undefined', () => {
    expect(getGitInfo(join(tmpDir, 'nonexistent'))).toBeUndefined()
  })

  it('干净 git 仓库返回 isClean=true 和正确分支', () => {
    const repo = join(tmpDir, 'clean-repo')
    initRepo(repo)
    makeCommit(repo, 'initial')

    const info = getGitInfo(repo)
    expect(info).toBeDefined()
    expect(info!.branch).toBeTruthy()
    expect(info!.isClean).toBe(true)
    expect(info!.statusText).toBe('')
  })

  it('有未暂存修改时 isClean=false 且 statusText 非空', () => {
    const repo = join(tmpDir, 'dirty-repo')
    initRepo(repo)
    makeCommit(repo, 'initial')
    // 创建未追踪文件
    execSync('touch untracked.txt', { cwd: repo })

    const info = getGitInfo(repo)
    expect(info).toBeDefined()
    expect(info!.isClean).toBe(false)
    expect(info!.statusText).toContain('untracked.txt')
    expect(info!.branch).toBeTruthy()
  })

  it('有暂存修改时 isClean=false 且 statusText 包含 staged 文件', () => {
    const repo = join(tmpDir, 'staged-repo')
    initRepo(repo)
    makeCommit(repo, 'initial')
    execSync('touch staged.txt', { cwd: repo })
    execSync('git add staged.txt', { cwd: repo })

    const info = getGitInfo(repo)
    expect(info).toBeDefined()
    expect(info!.isClean).toBe(false)
    expect(info!.statusText).toContain('staged.txt')
  })

  it('分离 HEAD 状态返回正确的分支信息', () => {
    const repo = join(tmpDir, 'detached-repo')
    initRepo(repo)
    makeCommit(repo, 'first')
    // 下面 git 会打印"分离头指针"提示，那是 git 对**临时仓库**的提示，不影响主仓库
    // 用 process.stdout.write 绕过 vitest 对 console 的捕获，让上下文消息直接显示
    process.stdout.write(
      '    ┌─ [git-status 测试] 下面这段 git detached HEAD 提示来自临时仓库 tmp/git-status-test/detached-repo，不影响当前项目\n',
    )
    execSync('git checkout HEAD~0', { cwd: repo }) // detach HEAD
    process.stdout.write('    └─ [git-status 测试] 临时仓库 detached HEAD 测试结束\n')

    const info = getGitInfo(repo)
    expect(info).toBeDefined()
    // git rev-parse --abbrev-ref HEAD 在 detached HEAD 时返回 "HEAD"
    expect(info!.branch).toBe('HEAD')
  })
})
