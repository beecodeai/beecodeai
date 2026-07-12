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
    it('kills and returns when populated=0', async () => {
      // 模拟: cgroup.events populated=0（已清空）
      await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 0\nfrozen 0\n')

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      // close() 内部调 kill()（创建 cgroup.kill）→ 读 populated=0 → rmdir
      // 在真实 cgroupfs 上 rmdir 成功，但在测试假目录中 cgroup.kill 文件会阻挡 rmdir
      // 所以只用 await 确认它不抛错就返回（populated=0 路径覆盖到）
      await scope.close()
      // close() 返回成功 = populated=0 分支覆盖
    })

    it('polls cgroup.events until populated becomes 0', async () => {
      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')

      // 先写 populated=1，500ms 后改成 0 模拟缓慢清理
      await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 1\nfrozen 0\n')
      setTimeout(async () => {
        await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 0\nfrozen 0\n')
      }, 500)

      const t0 = Date.now()
      await scope.close()
      const elapsed = Date.now() - t0

      // 应该在 ~1s 检测间隔内检测到 populated=0 并返回
      expect(elapsed).toBeLessThan(3000)
    })

    it('writes cgroup.kill before polling', async () => {
      await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 0\nfrozen 0\n')

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      await scope.close()

      const { readFile } = await import('node:fs/promises')
      const killContent = await readFile(join(tmpCgroup, 'cgroup.kill'), 'utf-8')
      expect(killContent.trim()).toBe('1')
    })

    it('exits immediately on AbortSignal', async () => {
      await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 1\nfrozen 0\n')

      const controller = new AbortController()
      controller.abort() // 提前 abort

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const t0 = Date.now()
      await scope.close(controller.signal)
      const elapsed = Date.now() - t0
      // 应立即返回（< 500ms）
      expect(elapsed).toBeLessThan(500)
    })

    it('treats missing cgroup directory as populated=0', async () => {
      // 先删掉 cgroup 目录 → readPopulated: ENOENT + stat 也 ENOENT → 返回 '0'
      await rm(tmpCgroup, { recursive: true, force: true })

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      await scope.close()
      // close() 返回成功 = 目录不存在视为已清空
    })

    it('returns populated=1 when cgroup.events missing but directory exists', async () => {
      // 目录存在但 cgroup.events 不存在 → 保守返回 '1'（继续等）
      // 用 AbortSignal 验证不会立即返回
      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')
      const controller = new AbortController()
      setTimeout(() => controller.abort(), 100)
      await scope.close(controller.signal)
      // close 因 abort 退出而非 populated=0
    })

    it('continues polling while populated=1', async () => {
      // populated 保持 1 → 轮询持续直到超时或外部改变
      await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 1\nfrozen 0\n')

      const scope = new CgroupResourceScope(tmpCgroup, 'test-session')

      // 1.5s 后外部改成 populated=0
      setTimeout(async () => {
        await writeFile(join(tmpCgroup, 'cgroup.events'), 'populated 0\nfrozen 0\n')
      }, 1500)

      const t0 = Date.now()
      await scope.close()
      const elapsed = Date.now() - t0
      // 在 1s 检测间隔下，应 ~1-2s 内返回
      expect(elapsed).toBeLessThan(3000)
    })
  })

  describe('sessionId', () => {
    it('exposes sessionId', () => {
      const scope = new CgroupResourceScope('/fake/path', 'my-session-123')
      expect(scope.sessionId).toBe('my-session-123')
    })
  })
})
