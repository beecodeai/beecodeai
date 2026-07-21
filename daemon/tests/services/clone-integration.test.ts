/**
 * Git clone 优化集成测试
 *
 * 使用 file:// origin 模拟远程仓库，测试完整的克隆流程。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** 使用真实 git（绕过 PATH 中的 git wrapper） */
const REAL_GIT = '/usr/bin/git'
function gitExec(cwd: string, ...args: string[]): void {
  execFileSync(REAL_GIT, args, { cwd, stdio: 'pipe' })
}

vi.hoisted(() => {
  process.env.BEECODEAI_ENV = 'dev'
  process.env.BEECODEAI_DIR = `${process.cwd()}/tmp/vitest-clone-integration-dir`
})
// cleanup isolated BEECODEAI_DIR
afterAll(() => {
  rmSync(process.env.BEECODEAI_DIR ?? '', { recursive: true, force: true })
})

import { cloneRepoOptimized } from '../../src/services/clone-strategy'
import { ensureRepoCached, withRepoLock } from '../../src/services/git-cache'

describe('clone 集成测试', () => {
  let tempBase: string
  let originRepo: string
  let workDir: string
  let repoId: string

  beforeEach(() => {
    // 创建临时目录
    tempBase = mkdtempSync(join(tmpdir(), 'beecodeai-clone-integration-'))
    originRepo = join(tempBase, 'origin.git')
    workDir = join(tempBase, 'work')
    // 使用唯一 repoId 避免测试间 cache 冲突
    repoId = `test-repo-${Date.now()}-${Math.random().toString(36).slice(2)}`

    // 创建一个本地 git 仓库作为 origin
    mkdirSync(originRepo, { recursive: true })
    gitExec(originRepo, 'init', '--bare')

    // 创建一个工作目录，提交一些文件，然后推送到 origin
    mkdirSync(workDir, { recursive: true })
    gitExec(workDir, 'init')
    gitExec(workDir, 'branch', '-M', 'main')
    gitExec(workDir, 'config', 'user.email', 'test@test.com')
    gitExec(workDir, 'config', 'user.name', 'Test')
    writeFileSync(join(workDir, 'app.txt'), 'v1')
    gitExec(workDir, 'add', '.')
    gitExec(workDir, 'commit', '-m', 'initial')
    gitExec(workDir, 'remote', 'add', 'origin', originRepo)
    gitExec(workDir, 'push', 'origin', 'main')
  })

  afterEach(() => {
    rmSync(tempBase, { recursive: true, force: true })
  })

  describe('cloneRepoOptimized', () => {
    it('首次克隆成功', async () => {
      const workdir = join(tempBase, 'workdir1')
      mkdirSync(workdir, { recursive: true })

      const warning = await cloneRepoOptimized(workdir, repoId, originRepo, 'main')

      expect(warning).toBeUndefined()
      expect(existsSync(join(workdir, '.git'))).toBe(true)
      expect(existsSync(join(workdir, 'app.txt'))).toBe(true)
    })

    it('第二次克隆使用 cache', async () => {
      const workdir1 = join(tempBase, 'workdir1')
      const workdir2 = join(tempBase, 'workdir2')
      mkdirSync(workdir1, { recursive: true })
      mkdirSync(workdir2, { recursive: true })

      // 第一次克隆
      await cloneRepoOptimized(workdir1, repoId, originRepo, 'main')

      // 第二次克隆
      const warning = await cloneRepoOptimized(workdir2, repoId, originRepo, 'main')

      expect(warning).toBeUndefined()
      expect(existsSync(join(workdir2, '.git'))).toBe(true)
      expect(existsSync(join(workdir2, 'app.txt'))).toBe(true)
    })

    it('两个 workdir 完全独立', async () => {
      const workdir1 = join(tempBase, 'workdir1')
      const workdir2 = join(tempBase, 'workdir2')
      mkdirSync(workdir1, { recursive: true })
      mkdirSync(workdir2, { recursive: true })

      // 克隆两个 workdir
      await cloneRepoOptimized(workdir1, repoId, originRepo, 'main')
      await cloneRepoOptimized(workdir2, repoId, originRepo, 'main')

      // 修改 workdir1
      writeFileSync(join(workdir1, 'new-file.txt'), 'only in workdir1')

      // workdir2 不受影响
      expect(existsSync(join(workdir2, 'new-file.txt'))).toBe(false)
    })

    it('cache 更新生效', async () => {
      const workdir1 = join(tempBase, 'workdir1')
      const workdir2 = join(tempBase, 'workdir2')
      mkdirSync(workdir1, { recursive: true })
      mkdirSync(workdir2, { recursive: true })

      // 第一次克隆
      await cloneRepoOptimized(workdir1, repoId, originRepo, 'main')

      // 向 origin 推送新 commit
      const workDir = join(tempBase, 'work')
      writeFileSync(join(workDir, 'app.txt'), 'v2')
      gitExec(workDir, 'add', '.')
      gitExec(workDir, 'commit', '-m', 'update')
      gitExec(workDir, 'push', 'origin', 'main')

      // 第二次克隆（应该 fetch 到 v2）
      await cloneRepoOptimized(workdir2, repoId, originRepo, 'main')

      // workdir2 应该有 v2
      const content = require('node:fs').readFileSync(join(workdir2, 'app.txt'), 'utf-8')
      expect(content).toBe('v2')
    })
  })

  describe('ensureRepoCached', () => {
    it('首次创建 cache', async () => {
      const result = await ensureRepoCached(repoId, originRepo, 'main')

      expect(result.cachePath).toBeDefined()
      expect(result.warning).toBeUndefined()
      expect(existsSync(result.cachePath)).toBe(true)
    })

    it('第二次使用已有 cache（fetch 成功）', async () => {
      // 首次创建
      await ensureRepoCached(repoId, originRepo, 'main')

      // 第二次使用（origin 还在，fetch 应该成功）
      const result = await ensureRepoCached(repoId, originRepo, 'main')

      expect(result.cachePath).toBeDefined()
      // fetch 成功时 warning 应该是 undefined
      expect(result.warning).toBeUndefined()
    })

    it('fetch 失败时保留旧 cache + warning', async () => {
      // 首次创建
      await ensureRepoCached(repoId, originRepo, 'main')

      // 删除 origin（模拟网络问题）
      rmSync(originRepo, { recursive: true, force: true })

      // 第二次使用（fetch 会失败）
      const result = await ensureRepoCached(repoId, originRepo, 'main')

      expect(result.cachePath).toBeDefined()
      // fetch 失败时应该有 warning
      expect(result.warning).toBeDefined()
      expect(result.warning).toContain('Cache update failed')
      // cache 应该还在（方案 A：保留旧 cache）
      expect(existsSync(result.cachePath)).toBe(true)
    })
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
})
