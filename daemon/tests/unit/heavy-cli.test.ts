/**
 * heavy CLI 命令单元测试
 *
 * 测试纯函数逻辑：name 校验、路径解析、配额计算。
 * cgroup 集成测试在真实 cgroup v2 环境执行（CI 需要 Linux）。
 */

import { describe, expect, it } from 'vitest'
import {
  getDaemonCpuQuotaPercent,
  getDaemonMemoryHighPercent,
  getDaemonMemoryMaxPercent,
  getHeavyQuotaOfDaemonPercent,
} from '../../src/env-config'
import { computeCpuMax, computeMemoryBytes } from '../../src/resources/system-info'
import { HEAVY_NAME_RE } from '../../src/services/heavy-name'

// ─── name 格式校验 ────────────────────────────────────────────────

describe('heavy name 格式校验', () => {
  it('接受合法名称', () => {
    expect(HEAVY_NAME_RE.test('test-vm')).toBe(true)
    expect(HEAVY_NAME_RE.test('ubuntu-installer')).toBe(true)
    expect(HEAVY_NAME_RE.test('dev-postgres')).toBe(true)
    expect(HEAVY_NAME_RE.test('a')).toBe(true)
    expect(HEAVY_NAME_RE.test('a'.repeat(63))).toBe(true)
    expect(HEAVY_NAME_RE.test('build-env-2')).toBe(true)
  })

  it('拒绝非法名称', () => {
    // 空格
    expect(HEAVY_NAME_RE.test('test vm')).toBe(false)
    // 大写开头
    expect(HEAVY_NAME_RE.test('Test-VM')).toBe(false)
    // 非法字符
    expect(HEAVY_NAME_RE.test('test/vm')).toBe(false)
    expect(HEAVY_NAME_RE.test('test.vm')).toBe(false)
    expect(HEAVY_NAME_RE.test('../session-xxx')).toBe(false)
    expect(HEAVY_NAME_RE.test('/etc/passwd')).toBe(false)
    // 空字符串
    expect(HEAVY_NAME_RE.test('')).toBe(false)
    // 超长
    expect(HEAVY_NAME_RE.test('a'.repeat(64))).toBe(false)
    // 数字开头
    expect(HEAVY_NAME_RE.test('2nd-vm')).toBe(false)
  })

  it('拒绝目录穿越 payload', () => {
    // 这些在 join() 前被 HEAVY_NAME_RE 拦截
    expect(HEAVY_NAME_RE.test('../../session-xxx')).toBe(false)
    expect(HEAVY_NAME_RE.test('..')).toBe(false)
    expect(HEAVY_NAME_RE.test('../')).toBe(false)
    expect(HEAVY_NAME_RE.test('test/../vm')).toBe(false)
    expect(HEAVY_NAME_RE.test('test\\vm')).toBe(false)
  })
})

// ─── 配额计算 ─────────────────────────────────────────────────────

describe('heavy 配额计算', () => {
  it('默认 80% daemon 配额', () => {
    const heavyPercent = getHeavyQuotaOfDaemonPercent()
    expect(heavyPercent).toBe(80)
  })

  it('CPU 配额 = daemon_cpu% × heavy%/100', () => {
    const daemonCpuPercent = getDaemonCpuQuotaPercent() // 80
    const heavyPercent = getHeavyQuotaOfDaemonPercent() // 80
    const effectiveCpuPercent = (daemonCpuPercent * heavyPercent) / 100 // 64

    const cpuMax = computeCpuMax(effectiveCpuPercent, 16) // 16 cores
    // quota = 16 * 0.64 * 100000 = 1024000
    expect(cpuMax).toBe('1024000 100000')
  })

  it('CPU 配额在单核系统上至少为 1', () => {
    const cpuMax = computeCpuMax(64, 1)
    // quota = max(1, floor(1 * 0.64 * 100000)) = 64000
    expect(cpuMax).toBe('64000 100000')
  })

  it('MemoryMax = physical × daemon_mem_max% × heavy%/100', () => {
    const daemonMemMaxPercent = getDaemonMemoryMaxPercent() // 80
    const heavyPercent = getHeavyQuotaOfDaemonPercent() // 80
    const effectiveMemMaxPercent = (daemonMemMaxPercent * heavyPercent) / 100 // 64

    const memTotal = 64 * 1024 * 1024 * 1024 // 64GB
    const memoryMax = computeMemoryBytes(effectiveMemMaxPercent, memTotal)
    // 64GB * 0.64 = 43980465111 bytes
    expect(Number(memoryMax)).toBe(Math.floor(memTotal * 0.64))
  })

  it('MemoryHigh = physical × daemon_mem_high% × heavy%/100', () => {
    const daemonMemHighPercent = getDaemonMemoryHighPercent() // 70
    const heavyPercent = getHeavyQuotaOfDaemonPercent() // 80
    const effectiveMemHighPercent = (daemonMemHighPercent * heavyPercent) / 100 // 56

    const memTotal = 64 * 1024 * 1024 * 1024 // 64GB
    const memoryHigh = computeMemoryBytes(effectiveMemHighPercent, memTotal)
    // 64GB * 0.56 = 38482906972 bytes
    expect(Number(memoryHigh)).toBe(Math.floor(memTotal * 0.56))
  })
})

// ─── 内存格式化 ────────────────────────────────────────────────────

describe('内存格式化', () => {
  function formatMem(bytes: number): string {
    if (bytes > 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}G`
    if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)}M`
    return `${(bytes / 1024).toFixed(0)}K`
  }

  it('GB 级别', () => {
    expect(formatMem(2.1 * 1024 * 1024 * 1024)).toBe('2.1G')
    expect(formatMem(8 * 1024 * 1024 * 1024)).toBe('8.0G')
  })

  it('MB 级别', () => {
    expect(formatMem(512 * 1024 * 1024)).toBe('512M')
    expect(formatMem(1023 * 1024 * 1024)).toBe('1023M')
  })

  it('KB 级别', () => {
    expect(formatMem(512 * 1024)).toBe('512K')
    expect(formatMem(0)).toBe('0K')
  })
})
