/**
 * src/resources/resource-guard.ts 单元测试
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RuntimeResourceScope } from '../../src/resources/interface'
import { ResourceGuard } from '../../src/resources/resource-guard'

describe('ResourceGuard', () => {
  let tmpRoot: string

  beforeEach(async () => {
    tmpRoot = join(tmpdir(), `test-guard-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await mkdir(tmpRoot, { recursive: true })
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true })
  })

  describe('createScope', () => {
    it('creates session cgroup and returns CgroupResourceScope', async () => {
      // 模拟 delegated root 环境
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope = await guard.createScope('test-session-123')

      expect(scope.sessionId).toBe('test-session-123')
      expect(scope).toBeDefined()

      // 验证 session cgroup 目录已创建
      const { stat } = await import('node:fs/promises')
      const sessionDir = join(tmpRoot, 'session-test-session-123')
      await expect(stat(sessionDir)).resolves.toBeDefined()

      await scope.close()
    })

    it('enables subtree_control on first creation', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids cpuset')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('test-1')

      // subtree_control 应已被启用
      const { readFile } = await import('node:fs/promises')
      const sc = await readFile(join(tmpRoot, 'cgroup.subtree_control'), 'utf-8')
      // 包含我们需要的控制器（顺序可能不同）
      expect(sc).toContain('cpu')
      expect(sc).toContain('memory')
      expect(sc).toContain('pids')
    })

    it('writes default resource limits to session cgroup', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope = await guard.createScope('test-limits')

      const { readFile } = await import('node:fs/promises')
      const sessionDir = join(tmpRoot, 'session-test-limits')

      const cpuMax = await readFile(join(sessionDir, 'cpu.max'), 'utf-8')
      expect(cpuMax.trim()).toBeTruthy()

      const memMax = await readFile(join(sessionDir, 'memory.max'), 'utf-8')
      expect(memMax.trim()).toBeTruthy()

      const pidsMax = await readFile(join(sessionDir, 'pids.max'), 'utf-8')
      expect(pidsMax.trim()).toBeTruthy()

      await scope.close()
    })

    it('subtree_control enablement is idempotent', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('test-a')
      // 第二次 create 不会报错
      await guard.createScope('test-b')

      // 两个 session 目录都存在
      const { stat } = await import('node:fs/promises')
      await expect(stat(join(tmpRoot, 'session-test-a'))).resolves.toBeDefined()
      await expect(stat(join(tmpRoot, 'session-test-b'))).resolves.toBeDefined()

      // 清理
      const scopeA = await guard.createScope('test-a-extra')
      await scopeA.close()
    })

    it('sanitizes sessionId for directory name', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope = await guard.createScope('a/b:c d')

      const { stat } = await import('node:fs/promises')
      await expect(stat(join(tmpRoot, 'session-a-b-c-d'))).resolves.toBeDefined()

      await scope.close()
    })
  })

  describe('detectEnvironment', () => {
    it('returns not-delegated when directory is not writable', async () => {
      // tmpRoot 没有正确的 cgroup 文件，应降级
      const guard = new ResourceGuard(tmpRoot)
      const reason = await guard.detectEnvironment()
      // 缺少 cgroup.controllers → controllers-unavailable 或 not-delegated
      expect(['not-delegated', 'controllers-unavailable']).toContain(reason)
    })

    it('returns cgroup-ready when all conditions met', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const reason = await guard.detectEnvironment()
      expect(reason).toBe('cgroup-ready')
    })
  })

  describe('getCapabilities', () => {
    it('returns attach-pid capabilities when scope is CgroupResourceScope', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('test')
      const caps = guard.getCapabilities()

      expect(caps.processIsolation).toBe('attach-pid')
      expect(caps.hardKill).toBe(true)
      expect(caps.resourceStats).toBe(true)
    })

    it('returns unsupported when scope is Noop', () => {
      const guard = new ResourceGuard('/nonexistent/path')
      const caps = guard.getCapabilities()

      expect(caps.processIsolation).toBe('unsupported')
      expect(caps.hardKill).toBe(false)
      expect(caps.resourceStats).toBe(false)
    })
  })

  describe('currentScope', () => {
    it('returns the most recently created scope', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope = await guard.createScope('test-scope-ref')
      expect(guard.currentScope).toBe(scope)
    })
  })
})
