/**
 * Git 基准仓库缓存管理测试
 */

import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CACHE_DIR } from '../../src/services/exec-utils'
import { ensureRepoCached, locks, withRepoLock } from '../../src/services/git-cache'

vi.hoisted(() => {
  process.env.BEECODEAI_ENV = 'dev'
  process.env.BEECODEAI_DIR = `${process.cwd()}/tmp/vitest-git-cache-dir`
})
// cleanup isolated BEECODEAI_DIR
afterAll(async () => {
  await rm(process.env.BEECODEAI_DIR ?? '', { recursive: true, force: true })
})

describe('withRepoLock', () => {
  it('同一 repoId 串行执行', async () => {
    const order: number[] = []

    const task1 = withRepoLock('repo-1', async () => {
      order.push(1)
      await new Promise((resolve) => setTimeout(resolve, 50))
      order.push(2)
    })

    const task2 = withRepoLock('repo-1', async () => {
      order.push(3)
    })

    await Promise.all([task1, task2])
    expect(order).toEqual([1, 2, 3])
  })

  it('不同 repoId 并行执行', async () => {
    const order: string[] = []

    const task1 = withRepoLock('repo-a', async () => {
      order.push('a-start')
      await new Promise((resolve) => setTimeout(resolve, 50))
      order.push('a-end')
    })

    const task2 = withRepoLock('repo-b', async () => {
      order.push('b-start')
      await new Promise((resolve) => setTimeout(resolve, 10))
      order.push('b-end')
    })

    await Promise.all([task1, task2])
    // b 可能先于 a 完成
    expect(order).toContain('a-start')
    expect(order).toContain('a-end')
    expect(order).toContain('b-start')
    expect(order).toContain('b-end')
  })

  it('锁清理后不会内存泄漏', async () => {
    // 执行多次，验证锁在使用后被正确清理
    for (let i = 0; i < 5; i++) {
      await withRepoLock(`repo-cleanup-${i}`, async () => {
        // 空操作
      })
    }
    // 所有已完成的锁应该已从 Map 中清除
    for (let i = 0; i < 5; i++) {
      expect(locks.has(`repo-cleanup-${i}`)).toBe(false)
    }
  })

  it('异常时锁能正确释放', async () => {
    const order: number[] = []

    try {
      await withRepoLock('repo-error', async () => {
        order.push(1)
        throw new Error('test error')
      })
    } catch {
      order.push(2)
    }

    // 锁释放后，后续任务能继续执行
    await withRepoLock('repo-error', async () => {
      order.push(3)
    })

    expect(order).toEqual([1, 2, 3])
  })
})

// ensureRepoCached URL 变更检测集成测试
// 使用临时 Git 仓库模拟 URL 变更场景
describe('ensureRepoCached URL 变更检测', () => {
  let tempBase: string
  let repo1Path: string
  let repo2Path: string
  const testRepoId = 'test-url-change-repo'
  const testBranch = 'main'

  beforeEach(async () => {
    // 创建临时基础目录
    tempBase = join(tmpdir(), `beecodeai-cache-test-${Date.now()}`)
    await mkdir(tempBase, { recursive: true })

    // 创建两个不同的测试仓库（模拟不同 URL 指向不同内容）
    repo1Path = join(tempBase, 'repo1')
    mkdirSync(repo1Path, { recursive: true })
    execSync('git init -b main', { cwd: repo1Path })
    execSync('git config user.email test@test.com', { cwd: repo1Path })
    execSync('git config user.name test', { cwd: repo1Path })
    writeFileSync(join(repo1Path, 'README.md'), '# Repo 1')
    execSync('git add README.md', { cwd: repo1Path })
    execSync('git commit -m "init repo1"', { cwd: repo1Path })

    repo2Path = join(tempBase, 'repo2')
    mkdirSync(repo2Path, { recursive: true })
    execSync('git init -b main', { cwd: repo2Path })
    execSync('git config user.email test@test.com', { cwd: repo2Path })
    execSync('git config user.name test', { cwd: repo2Path })
    writeFileSync(join(repo2Path, 'README.md'), '# Repo 2')
    execSync('git add README.md', { cwd: repo2Path })
    execSync('git commit -m "init repo2"', { cwd: repo2Path })

    // 清理可能遗留的缓存
    const cachePath = join(CACHE_DIR, 'repos', testRepoId)
    await rm(cachePath, { recursive: true, force: true })
  })

  afterEach(async () => {
    // 清理缓存
    const cachePath = join(CACHE_DIR, 'repos', testRepoId)
    await rm(cachePath, { recursive: true, force: true })
    // 清理临时文件
    await rm(tempBase, { recursive: true, force: true })
  })

  it('首次克隆创建缓存', async () => {
    const result = await ensureRepoCached(testRepoId, repo1Path, testBranch)
    expect(result.cachePath).toBe(join(CACHE_DIR, 'repos', testRepoId, 'source'))
    expect(result.warning).toBeUndefined()
    expect(existsSync(result.cachePath)).toBe(true)
    // 验证内容来自 repo1
    const readme = execSync('cat README.md', { cwd: result.cachePath }).toString().trim()
    expect(readme).toBe('# Repo 1')
  })

  it('远端 commit 未变化时跳过 clean', async () => {
    // 首次克隆
    await ensureRepoCached(testRepoId, repo1Path, testBranch)
    const cachePath = join(CACHE_DIR, 'repos', testRepoId, 'source')

    // 修改缓存中的文件（模拟 fetch 之外的状态）
    writeFileSync(join(cachePath, 'EXTRA.md'), '# extra')

    // 再次调用，URL 一致
    await ensureRepoCached(testRepoId, repo1Path, testBranch)

    // source 是 daemon-owned；无变化 refresh 不能执行 clean。
    // 此文件作为可观测哨兵，证明 clean 没有被调用。
    expect(existsSync(join(cachePath, 'EXTRA.md'))).toBe(true)
  })

  it('远端 commit 变化时 clean source', async () => {
    await ensureRepoCached(testRepoId, repo1Path, testBranch)
    const cachePath = join(CACHE_DIR, 'repos', testRepoId, 'source')
    writeFileSync(join(cachePath, 'EXTRA.md'), '# extra')

    writeFileSync(join(repo1Path, 'README.md'), '# Repo 1 v2')
    execSync('git add README.md', { cwd: repo1Path })
    execSync('git commit -m update', { cwd: repo1Path })

    await ensureRepoCached(testRepoId, repo1Path, testBranch)

    expect(existsSync(join(cachePath, 'EXTRA.md'))).toBe(false)
    expect(execSync('cat README.md', { cwd: cachePath }).toString().trim()).toBe('# Repo 1 v2')
  })

  it('URL 变更时重建缓存', async () => {
    // 用 repo1 的路径作为 URL 首次克隆
    await ensureRepoCached(testRepoId, repo1Path, testBranch)
    const cachePath = join(CACHE_DIR, 'repos', testRepoId, 'source')
    expect(existsSync(cachePath)).toBe(true)

    // 标记文件以验证缓存被重建
    writeFileSync(join(cachePath, 'MARKER'), 'old')

    // URL 变更为 repo2
    const result = await ensureRepoCached(testRepoId, repo2Path, testBranch)
    expect(result.warning).toBeUndefined()

    // 缓存应被重建，内容来自 repo2
    const readme = execSync('cat README.md', { cwd: cachePath }).toString().trim()
    expect(readme).toBe('# Repo 2')

    // 旧标记文件应不存在（缓存已重建）
    expect(existsSync(join(cachePath, 'MARKER'))).toBe(false)
  })
})
