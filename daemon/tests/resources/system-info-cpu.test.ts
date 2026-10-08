import { describe, expect, it, vi } from 'vitest'
import { readSystemCpuUsedPercent, sampleCpuTimes } from '../../src/resources/system-info'

const cpu = (user: number, nice: number, sys: number, idle: number, irq: number) => ({
  model: 'test',
  speed: 1,
  times: { user, nice, sys, idle, irq },
})

describe('readSystemCpuUsedPercent', () => {
  it('按两次采样的累计时间差求整机使用率', async () => {
    const samples = [
      { idle: 100, total: 200 },
      { idle: 150, total: 300 },
    ]
    const sample = vi.fn(() => samples.shift() ?? { idle: 0, total: 0 })
    const sleep = vi.fn(async () => {})

    await expect(readSystemCpuUsedPercent(100, { sample, sleep })).resolves.toBe(50)
    expect(sleep).toHaveBeenCalledWith(100)
  })

  it('总时间没有推进时返回 0，不产出 NaN', async () => {
    const sample = vi.fn(() => ({ idle: 100, total: 200 }))
    await expect(readSystemCpuUsedPercent(100, { sample, sleep: async () => {} })).resolves.toBe(0)
  })

  it('使用率被夹在 0-100 之间', async () => {
    const samples = [
      { idle: 0, total: 0 },
      { idle: 0, total: 200 },
    ]
    const sample = vi.fn(() => samples.shift() ?? { idle: 0, total: 0 })
    await expect(readSystemCpuUsedPercent(1, { sample, sleep: async () => {} })).resolves.toBe(100)
  })
})

describe('sampleCpuTimes', () => {
  it('汇总所有核心的累计时间', () => {
    expect(sampleCpuTimes([cpu(1, 0, 1, 2, 0), cpu(2, 0, 0, 1, 1)])).toEqual({ idle: 3, total: 8 })
  })
})
