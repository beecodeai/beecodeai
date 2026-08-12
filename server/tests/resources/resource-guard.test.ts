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
      const sessionDir = join(tmpRoot, 'sessions', 'test-session-123')
      await expect(stat(sessionDir)).resolves.toBeDefined()
      await expect(stat(join(tmpRoot, 'sessions'))).resolves.toBeDefined()

      // AbortSignal 退出 close 轮询（非 cgroupfs 无法做 rmdir 验证）
      const ctrl = new AbortController()
      setTimeout(() => ctrl.abort(), 50)
      await scope.close(ctrl.signal)
    })

    it('close() succeeds when cgroup is empty (populated=0)', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope = await guard.createScope('test-close')

      const ctrl = new AbortController()
      setTimeout(() => ctrl.abort(), 50)
      await scope.close(ctrl.signal)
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
      const sessionDir = join(tmpRoot, 'sessions', 'test-limits')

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
      expect(pidsMax.trim()).toBe('1024')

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
      await expect(stat(join(tmpRoot, 'sessions', 'test-a'))).resolves.toBeDefined()
      await expect(stat(join(tmpRoot, 'sessions', 'test-b'))).resolves.toBeDefined()
    })

    it('sanitizes sessionId for directory name', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.createScope('a/b:c d')

      const { stat } = await import('node:fs/promises')
      await expect(stat(join(tmpRoot, 'sessions', 'a-b-c-d'))).resolves.toBeDefined()
    })
  })

  describe('ensureSessionsRoot', () => {
    it('initializes the sessions pressure domain before any session exists', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      await guard.ensureSessionsRoot()

      const { readFile, stat } = await import('node:fs/promises')
      await expect(stat(join(tmpRoot, 'sessions'))).resolves.toBeDefined()
      const subtreeControl = await readFile(
        join(tmpRoot, 'sessions', 'cgroup.subtree_control'),
        'utf-8',
      )
      expect(subtreeControl).toContain('cpu')
      expect(subtreeControl).toContain('io')
      expect(subtreeControl).toContain('memory')
      expect(subtreeControl).toContain('pids')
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

  describe('isAlive stale scope detection', () => {
    it('reuses alive scope (cgroup directory exists)', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope1 = await guard.createScope('session-alive')
      const scope2 = await guard.createScope('session-alive')

      // 目录存在 → isAlive() 返回 true → 复用
      expect(scope2).toBe(scope1)
      expect(guard.activeScopeCount).toBe(1)
    })

    it('does NOT reuse stale scope when cgroup directory deleted', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope1 = await guard.createScope('session-stale')

      // 模拟 cgroup 目录被外部删除
      const { rm } = await import('node:fs/promises')
      const cgroupPath = join(tmpRoot, 'sessions', 'session-stale')
      await rm(cgroupPath, { recursive: true, force: true })

      const scope2 = await guard.createScope('session-stale')

      // 目录不存在 → isAlive() 返回 false → 不复用，重新创建
      expect(scope2).not.toBe(scope1)
      expect(guard.activeScopeCount).toBe(1)

      const { stat } = await import('node:fs/promises')
      await expect(stat(cgroupPath)).resolves.toBeDefined()
    })

    it('Noop scope isAlive returns true (throws on create for missing cgroup root)', async () => {
      // 使用不存在的路径 → createScope 降级为 Noop
      const guard = new ResourceGuard('/nonexistent/root')
      const noop1 = await guard.createScope('session-noop-alive')
      const noop2 = await guard.createScope('session-noop-alive')

      // Noop scope 永远 alive → 幂等复用行为不变
      expect(noop2).toBe(noop1)
      expect(guard.activeScopeCount).toBe(1)
    })

    it('cleanup + close + unregister allows re-create after successful cleanup', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')

      const guard = new ResourceGuard(tmpRoot)
      const scope1 = await guard.createScope('session-recreate')

      // 模拟正常 cleanup: kill + close + unregister
      await scope1.kill()
      const ctrl = new AbortController()
      setTimeout(() => ctrl.abort(), 50)
      await scope1.close(ctrl.signal)
      guard.unregisterScope('session-recreate')

      // 确认已从注册表移除
      expect(guard.getScope('session-recreate')).toBeUndefined()

      // 清理残留目录（测试非 cgroupfs 环境 rmdir 可能失败）
      const cgroupPath = join(tmpRoot, 'sessions', 'session-recreate')
      await rm(cgroupPath, { recursive: true, force: true })

      // 再次创建应返回新 scope（不是复用旧对象）
      const scope2 = await guard.createScope('session-recreate')
      expect(scope2).not.toBe(scope1)
      expect(scope2.sessionId).toBe('session-recreate')
      expect(guard.activeScopeCount).toBe(1)
    })
  })

  describe('EEXIST stale cgroup cleanup', () => {
    it('handles empty stale directory', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')
      await mkdir(join(tmpRoot, 'sessions'), { recursive: true })
      await mkdir(join(tmpRoot, 'sessions', 'ee-empty'))
      const guard = new ResourceGuard(tmpRoot)
      const scope = await guard.createScope('ee-empty')
      expect(scope.sessionId).toBe('ee-empty')
      const ctrl = new AbortController()
      setTimeout(() => ctrl.abort(), 50)
      await scope.close(ctrl.signal)
    })

    // Note: empty cgroup.procs in real cgroupfs is semantically identical
    // to empty directory (rmdir succeeds on both). Not testable with fake
    // directories because rmdir fails on ENOTEMPTY with pseudofiles.

    it('fail-closed when residual PIDs cannot be killed', async () => {
      await writeFile(join(tmpRoot, 'cgroup.controllers'), 'cpu io memory pids')
      await writeFile(join(tmpRoot, 'cgroup.subtree_control'), '')
      await mkdir(join(tmpRoot, 'sessions'), { recursive: true })
      await mkdir(join(tmpRoot, 'sessions', 'ee-stuck'))
      await writeFile(join(tmpRoot, 'sessions', 'ee-stuck', 'cgroup.procs'), '99999')
      const guard = new ResourceGuard(tmpRoot)
      await expect(guard.createScope('ee-stuck')).rejects.toThrow(/Cannot create session cgroup/)
      const { rm } = await import('node:fs/promises')
      await rm(join(tmpRoot, 'sessions', 'ee-stuck'), { recursive: true, force: true })
    })
  })

  describe('cleanupStaleSessionCgroups', () => {
    // 用真正空目录测试：真实 cgroupfs 里进程清空后 rmdir 空 cgroup 会成功；
    // 测试目录里带真实 cgroup.procs 文件会 ENOTEMPTY（见上文 createScope 注释），故这里只造空目录。
    it('删除 0 进程的残留 session cgroup 空目录', async () => {
      const { stat } = await import('node:fs/promises')
      await mkdir(join(tmpRoot, 'sessions'), { recursive: true })
      await mkdir(join(tmpRoot, 'sessions', 'empty-a'))
      await mkdir(join(tmpRoot, 'sessions', 'empty-b'))

      const guard = new ResourceGuard(tmpRoot)
      const result = await guard.cleanupStaleSessionCgroups()

      expect(result.removed).toBe(2)
      await expect(stat(join(tmpRoot, 'sessions', 'empty-a'))).rejects.toThrow()
      await expect(stat(join(tmpRoot, 'sessions', 'empty-b'))).rejects.toThrow()
    })

    it('不删除仍有活进程的 session cgroup（边界：非空必须保留）', async () => {
      const { stat, rm } = await import('node:fs/promises')
      await mkdir(join(tmpRoot, 'sessions'), { recursive: true })
      await mkdir(join(tmpRoot, 'sessions', 'live'))
      await writeFile(join(tmpRoot, 'sessions', 'live', 'cgroup.procs'), '12345')

      const guard = new ResourceGuard(tmpRoot)
      const result = await guard.cleanupStaleSessionCgroups()

      expect(result.removed).toBe(0)
      expect(result.skipped).toBe(1)
      await expect(stat(join(tmpRoot, 'sessions', 'live'))).resolves.toBeDefined()
      await rm(join(tmpRoot, 'sessions', 'live'), { recursive: true, force: true })
    })

    it('不碰非 session-* 目录（边界：daemon 叶子/其它目录不受影响）', async () => {
      const { stat } = await import('node:fs/promises')
      await mkdir(join(tmpRoot, 'daemon'))
      await mkdir(join(tmpRoot, 'other-dir'))
      await mkdir(join(tmpRoot, 'sessions'), { recursive: true })
      await mkdir(join(tmpRoot, 'sessions', 'stale'))

      const guard = new ResourceGuard(tmpRoot)
      const result = await guard.cleanupStaleSessionCgroups()

      expect(result.removed).toBe(1) // 只删了 sessions/stale
      await expect(stat(join(tmpRoot, 'daemon'))).resolves.toBeDefined()
      await expect(stat(join(tmpRoot, 'other-dir'))).resolves.toBeDefined()
      await expect(stat(join(tmpRoot, 'sessions', 'stale'))).rejects.toThrow()
    })

    it('清理升级前遗留在 delegated root 的空 session-* cgroup', async () => {
      const { stat } = await import('node:fs/promises')
      await mkdir(join(tmpRoot, 'sessions'), { recursive: true })
      await mkdir(join(tmpRoot, 'session-legacy-empty'))

      const guard = new ResourceGuard(tmpRoot)
      const result = await guard.cleanupStaleSessionCgroups()

      expect(result.removed).toBe(1)
      await expect(stat(join(tmpRoot, 'session-legacy-empty'))).rejects.toThrow()
    })

    it('delegatedRoot 不存在时安全返回零（不抛）', async () => {
      const guard = new ResourceGuard(join(tmpRoot, 'nonexistent'))
      const result = await guard.cleanupStaleSessionCgroups()
      expect(result).toEqual({ removed: 0, skipped: 0 })
    })
  })
})
