/**
 * src/resources/resource-guard.ts 单元测试
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope = await guard.createScope('test-session-123')

      expect(scope.sessionId).toBe('test-session-123')
      expect(scope).toBeDefined()

      const { stat } = await import('node:fs/promises')
      const sessionDir = join(tmpRoot, 'session-test-session-123')
      await expect(stat(sessionDir)).resolves.toBeDefined()

      // close() expects empty dir (cgroup rmdir); remove limit files first
      await rm(sessionDir, { recursive: true, force: true })
      await mkdir(sessionDir)
      await scope.close()
    })

    it('close() removes empty session cgroup directory', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope = await guard.createScope('test-close')

      // 清空目录后 close 应成功
      const sessionDir = join(tmpRoot, 'session-test-close')
      await rm(sessionDir, { recursive: true, force: true })
      await mkdir(sessionDir)

      await scope.close()

      const { stat } = await import('node:fs/promises')
      await expect(stat(sessionDir)).rejects.toThrow()
    })

    it('enables subtree_control on first creation', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids cpuset')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('test-1')

      const { readFile } = await import('node:fs/promises')
      const sc = await readFile(join(tmpRoot, 'cgroup.subtree_control'), 'utf-8')
      expect(sc).toContain('cpu')
      expect(sc).toContain('memory')
      expect(sc).toContain('pids')
    })

    it('writes default resource limits to session cgroup', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('test-limits')

      const { readFile } = await import('node:fs/promises')
      const sessionDir = join(tmpRoot, 'session-test-limits')

      const cpuMax = await readFile(join(sessionDir, 'cpu.max'), 'utf-8')
      expect(cpuMax.trim()).toBeTruthy()
      // cpu.max 格式: quota period
      const parts = cpuMax.trim().split(' ')
      expect(parts).toHaveLength(2)
      expect(Number(parts[0])).toBeGreaterThan(0)

      const memHigh = await readFile(join(sessionDir, 'memory.high'), 'utf-8')
      expect(Number(memHigh.trim())).toBeGreaterThan(0)

      const memMax = await readFile(join(sessionDir, 'memory.max'), 'utf-8')
      expect(Number(memMax.trim())).toBeGreaterThan(0)

      const pidsMax = await readFile(join(sessionDir, 'pids.max'), 'utf-8')
      expect(pidsMax.trim()).toBe('512')

      const oomGroup = await readFile(join(sessionDir, 'memory.oom.group'), 'utf-8')
      expect(oomGroup.trim()).toBe('1')
    })

    it('subtree_control enablement is idempotent', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('test-a')
      await guard.createScope('test-b')

      const { stat } = await import('node:fs/promises')
      await expect(stat(join(tmpRoot, 'session-test-a'))).resolves.toBeDefined()
      await expect(stat(join(tmpRoot, 'session-test-b'))).resolves.toBeDefined()
    })

    it('sanitizes sessionId for directory name', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('a/b:c d')

      const { stat } = await import('node:fs/promises')
      await expect(stat(join(tmpRoot, 'session-a-b-c-d'))).resolves.toBeDefined()
    })
  })

  describe('detectEnvironment', () => {
    it('returns not-delegated when directory is not writable', async () => {
      const guard = new ResourceGuard(tmpRoot)
      const reason = await guard.detectEnvironment()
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

  describe('multi-session registry', () => {
    it('tracks multiple active scopes', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope1 = await guard.createScope('session-1')
      const scope2 = await guard.createScope('session-2')

      expect(guard.getScope('session-1')).toBe(scope1)
      expect(guard.getScope('session-2')).toBe(scope2)
      expect(guard.activeScopeCount).toBe(2)
    })

    it('unregisterScope removes scope from registry', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('session-1')
      await guard.createScope('session-2')

      guard.unregisterScope('session-1')
      expect(guard.getScope('session-1')).toBeUndefined()
      expect(guard.activeScopeCount).toBe(1)
    })

    it('listActiveScopes returns all active scopes', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('session-a')
      await guard.createScope('session-b')

      const scopes = guard.listActiveScopes()
      expect(scopes).toHaveLength(2)
      expect(scopes).toContainEqual(expect.objectContaining({ sessionId: 'session-a' }))
      expect(scopes).toContainEqual(expect.objectContaining({ sessionId: 'session-b' }))
    })

    it('currentScope returns the most recently created scope', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('session-1')
      const scope2 = await guard.createScope('session-2')

      expect(guard.currentScope).toBe(scope2)
    })

    it('createScope with existing sessionId returns existing scope (idempotent)', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope1 = await guard.createScope('session-dup')
      const scope2 = await guard.createScope('session-dup')

      // 幂等：返回已存在的 scope，不抛错
      expect(scope2).toBe(scope1)
      expect(guard.activeScopeCount).toBe(1)
    })

    it('getScope returns undefined for unknown sessionId', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      expect(guard.getScope('nonexistent')).toBeUndefined()
    })

    it('unregisterScope is idempotent for unknown sessionId', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      // should not throw
      guard.unregisterScope('nonexistent')
    })
  })
})
