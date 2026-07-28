/**
 * src/resources/cgroup-scope.ts 单元测试
 *
 * 使用临时目录模拟 cgroup 文件系统进行隔离测试。
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CgroupResourceScope } from '../../src/resources/cgroup-scope'

describe('CgroupResourceScope', () => {
  let tmpCgroup: string

  beforeEach(async () => {
    tmpCgroup = join(tmpdir(), `test-cgroup-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await mkdir(tmpCgroup, { recursive: true })
  })

  afterEach(async () => {
    await rm(tmpCgroup, { recursive: true, force: true })
  })

  describe('attachPid', () => {
    it('writes PID to cgroup.procs', async () => {
      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')

      await scope.attachPid(12345)

      const { readFile } = await import('node:fs/promises')
      const content = await readFile(join(tmpCgroup, 'cgroup.procs'), 'utf-8')
      expect(content.trim()).toBe('12345')
    })

    it('overwrites cgroup.procs with new PID', async () => {
      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')

      await scope.attachPid(111)
      await scope.attachPid(222)

      const { readFile } = await import('node:fs/promises')
      const content = await readFile(join(tmpCgroup, 'cgroup.procs'), 'utf-8')
      expect(content.trim()).toBe('222')
    })
  })

  describe('kill', () => {
    it('writes "1" to cgroup.kill', async () => {
      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')

      await scope.kill()

      const { readFile } = await import('node:fs/promises')
      const content = await readFile(join(tmpCgroup, 'cgroup.kill'), 'utf-8')
      expect(content.trim()).toBe('1')
    })
  })

  describe('waitUntilEmpty', () => {
    it('polls every 300ms until the cgroup drains without hard-killing it', async () => {
      await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 1\nfrozen 0\n')
      setTimeout(() => {
        void writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 0\nfrozen 0\n')
      }, 350)

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const startedAt = Date.now()

      await expect(scope.waitUntilEmpty(1_000)).resolves.toBe(true)

      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300)
      const { access } = await import('node:fs/promises')
      await expect(access(join(tmpCgroup, 'cgroup.kill'))).rejects.toThrow()
    })
  })

  describe('stats', () => {
    it('reads cpu.stat, memory.current, pids.current', async () => {
      // 准备模拟的 cgroup 文件
      await writeFile(
        join(tmpCgroup, 'cpu.stat'),
        'usage_usec 100000\nuser_usec 60000\nsystem_usec 40000\nnr_throttled 2\nthrottled_usec 5000\n',
      )
      await writeFile(join(tmpCgroup, 'memory.current'), '1048576')
      await writeFile(join(tmpCgroup, 'memory.peak'), '2097152')
      await writeFile(join(tmpCgroup, 'pids.current'), '42')
      await writeFile(
        join(tmpCgroup, 'io.stat'),
        '8:0 rbytes=1000 wbytes=2000 rios=10 wios=20 dbytes=0 dios=0\n',
      )

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const stats = await scope.stats()

      expect(stats.cpuUsageUsec).toBe(100000)
      expect(stats.cpuThrottledUsec).toBe(5000)
      expect(stats.cpuNrThrottled).toBe(2)
      expect(stats.memoryCurrent).toBe(1048576)
      expect(stats.memoryPeak).toBe(2097152)
      expect(stats.pidsCurrent).toBe(42)
      expect(stats.ioStats).toHaveLength(1)
      expect(stats.ioStats[0].device).toBe('8:0')
    })

    it('reads memory.stat anon/file, memory.events, and pressure files', async () => {
      await writeFile(
        join(tmpCgroup, 'cpu.stat'),
        'usage_usec 100000\nnr_throttled 2\nthrottled_usec 5000\n',
      )
      await writeFile(join(tmpCgroup, 'memory.current'), '1048576')
      await writeFile(join(tmpCgroup, 'memory.peak'), '2097152')
      await writeFile(join(tmpCgroup, 'memory.stat'), 'anon 524288\nfile 262144\nkernel 131072\n')
      await writeFile(join(tmpCgroup, 'memory.events'), 'high 3\nmax 0\noom 0\noom_kill 0\n')
      await writeFile(join(tmpCgroup, 'pids.current'), '42')
      await writeFile(
        join(tmpCgroup, 'io.stat'),
        '8:0 rbytes=1000 wbytes=2000 rios=10 wios=20 dbytes=0 dios=0\n',
      )
      await writeFile(
        join(tmpCgroup, 'cpu.pressure'),
        'some avg10=5.00 avg60=2.00 avg300=1.00 total=10000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
      )
      await writeFile(
        join(tmpCgroup, 'memory.pressure'),
        'some avg10=10.00 avg60=5.00 avg300=2.00 total=20000\nfull avg10=3.00 avg60=1.00 avg300=0.50 total=5000\n',
      )
      await writeFile(
        join(tmpCgroup, 'io.pressure'),
        'some avg10=1.00 avg60=0.50 avg300=0.20 total=3000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
      )

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const stats = await scope.stats()

      // existing fields
      expect(stats.cpuUsageUsec).toBe(100000)
      expect(stats.memoryCurrent).toBe(1048576)
      expect(stats.memoryPeak).toBe(2097152)
      expect(stats.pidsCurrent).toBe(42)

      // new fields: memory.stat
      expect(stats.memoryAnon).toBe(524288)
      expect(stats.memoryFile).toBe(262144)

      // new fields: memory.events
      expect(stats.memoryEvents.high).toBe(3)
      expect(stats.memoryEvents.max).toBe(0)
      expect(stats.memoryEvents.oom).toBe(0)
      expect(stats.memoryEvents.oomKill).toBe(0)
      expect(stats.memoryEvents.oomGroupKill).toBe(0)

      // new fields: pressure
      expect(stats.cpuPressure.some.avg10).toBeCloseTo(5.0)
      expect(stats.memoryPressure.some.avg10).toBeCloseTo(10.0)
      expect(stats.memoryPressure.full.avg10).toBeCloseTo(3.0)
      expect(stats.ioPressure.some.avg10).toBeCloseTo(1.0)
    })

    it('handles missing new files gracefully (defaults to zero)', async () => {
      await writeFile(join(tmpCgroup, 'cpu.stat'), 'usage_usec 0\n')
      await writeFile(join(tmpCgroup, 'memory.current'), '0')
      await writeFile(join(tmpCgroup, 'pids.current'), '0')
      await writeFile(join(tmpCgroup, 'io.stat'), '')

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const stats = await scope.stats()

      expect(stats.memoryAnon).toBe(0)
      expect(stats.memoryFile).toBe(0)
      expect(stats.memoryEvents.high).toBe(0)
      expect(stats.cpuPressure.some.avg10).toBe(0)
      expect(stats.memoryPressure.full.total).toBe(0)
    })

    it('handles missing memory.peak gracefully', async () => {
      await writeFile(join(tmpCgroup, 'cpu.stat'), 'usage_usec 0\n')
      await writeFile(join(tmpCgroup, 'memory.current'), '0')
      // 不创建 memory.peak
      await writeFile(join(tmpCgroup, 'pids.current'), '0')
      await writeFile(join(tmpCgroup, 'io.stat'), '')

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const stats = await scope.stats()

      expect(stats.memoryPeak).toBe(stats.memoryCurrent) // fallback to memory.current
    })

    it('handles completely missing files gracefully', async () => {
      // 不创建任何文件
      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const stats = await scope.stats()

      expect(stats.cpuUsageUsec).toBe(0)
      expect(stats.memoryCurrent).toBe(0)
      expect(stats.pidsCurrent).toBe(0)
      expect(stats.ioStats).toEqual([])
    })
  })

  describe('close', () => {
    it('does not hard-kill while waiting for a graceful drain', async () => {
      // populated=1 → close 进入轮询循环 → abort 在 100ms 后退出
      await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 1\nfrozen 0\n')
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 100)

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      await scope.close(controller.signal)

      const { access } = await import('node:fs/promises')
      await expect(access(join(tmpCgroup, 'cgroup.kill'))).rejects.toThrow()
    })

    it('polls cgroup.events at 1s intervals before warning', async () => {
      await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 1\nfrozen 0\n')

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const controller = new AbortController()
      // abort 在 2.5s 后——应已执行 2-3 轮轮询
      setTimeout(() => controller.abort(), 2500)

      const t0 = Date.now()
      await scope.close(controller.signal)
      const elapsed = Date.now() - t0
      // 应该在 ~2.5s 后 abort
      expect(elapsed).toBeGreaterThanOrEqual(2400)
      expect(elapsed).toBeLessThan(3500)
    })

    it('exits immediately on AbortSignal', async () => {
      await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 1\nfrozen 0\n')

      const controller = new AbortController()
      controller.abort()

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const t0 = Date.now()
      await scope.close(controller.signal)
      const elapsed = Date.now() - t0
      expect(elapsed).toBeLessThan(500)
    })

    it('treats missing cgroup directory as populated=0', async () => {
      await rm(tmpCgroup, { recursive: true, force: true })

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      await scope.close()
      // 目录不存在 → kill 抛错被 catch → readPopulated 返回 '0' → rmdir ENOENT → 视为成功
    })

    it('returns populated=1 when cgroup.events missing but directory exists', async () => {
      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 100)
      await scope.close(controller.signal)
      // close 因 abort 退出而非 populated=0
    })

    it('throws when rmdir fails with non-ENOENT error', async () => {
      // populated=0 但目录非空（有子目录+控制文件）→ rmdir ENOTEMPTY → 应抛错
      await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 0\nfrozen 0\n')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(join(tmpCgroup, 'subdir'))

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      await expect(scope.close()).rejects.toThrow()
    })
  })

  describe('sessionId', () => {
    it('exposes sessionId', () => {
      const scope = new CgroupResourceScope('/fake/path', 'my-session-123')
      expect(scope.sessionId).toBe('my-session-123')
    })
  })
})
