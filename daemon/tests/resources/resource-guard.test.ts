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

      const memMax = await readFile(join(sessionDir, 'memory.max'), 'utf-8')
      expect(memMax.trim()).toBeTruthy()

      const pidsMax = await readFile(join(sessionDir, 'pids.max'), 'utf-8')
      expect(pidsMax.trim()).toBeTruthy()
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
})
