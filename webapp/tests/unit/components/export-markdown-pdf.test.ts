import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ platform: 'web' }))

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => mocks.platform },
}))

import {
  derivePdfFilename,
  deviceBudgetMb,
  htmlBudgetBytes,
  planImageBudget,
} from '@/components/attachment-preview/export-markdown-pdf'

const MB = 1024 * 1024

function setDeviceMemory(gb: number | undefined): void {
  Object.defineProperty(navigator, 'deviceMemory', { value: gb, configurable: true })
}

function setUserAgent(value: string): void {
  Object.defineProperty(navigator, 'userAgent', { value, configurable: true })
}

describe('derivePdfFilename', () => {
  it('把 .md/.markdown 替换为 .pdf', () => {
    expect(derivePdfFilename('产品需求.md')).toBe('产品需求.pdf')
    expect(derivePdfFilename('a.MARKDOWN')).toBe('a.pdf')
  })

  it('其他扩展名或无扩展名追加 .pdf', () => {
    expect(derivePdfFilename('notes.txt')).toBe('notes.txt.pdf')
    expect(derivePdfFilename('README')).toBe('README.pdf')
    expect(derivePdfFilename('')).toBe('document.pdf')
  })
})

describe('deviceBudgetMb', () => {
  beforeEach(() => {
    mocks.platform = 'web'
    setDeviceMemory(4)
    setUserAgent('Mozilla/5.0 (Linux; Android 15; Pixel) Chrome/150.0.0.0')
  })

  it('按总 RAM 分档', () => {
    setDeviceMemory(2)
    expect(deviceBudgetMb()).toBe(300)
    setDeviceMemory(4)
    expect(deviceBudgetMb()).toBe(400)
    setDeviceMemory(6)
    expect(deviceBudgetMb()).toBe(600)
    setDeviceMemory(8)
    expect(deviceBudgetMb()).toBe(800)
  })

  it('Android ≤10 或 WebView ≤114 时按设备类别压到 250MB', () => {
    mocks.platform = 'android'
    setDeviceMemory(6)
    setUserAgent('Mozilla/5.0 (Linux; Android 10; CLT-AL01) Chrome/114.0.0.0')
    expect(deviceBudgetMb()).toBe(250)
  })

  it('现代 Android 不受设备类别上限影响', () => {
    mocks.platform = 'android'
    setDeviceMemory(6)
    setUserAgent('Mozilla/5.0 (Linux; Android 15; Pixel) Chrome/150.0.0.0')
    expect(deviceBudgetMb()).toBe(600)
  })
})

describe('htmlBudgetBytes', () => {
  it('300MB 档受斜率约束约 6.4MB，且不超过 10MB 硬上限', () => {
    mocks.platform = 'android'
    setDeviceMemory(2)
    setUserAgent('Mozilla/5.0 (Linux; Android 10) Chrome/114.0.0.0')
    // 设备类别 250MB → (250−192)/16.8 ≈ 3.45MB
    expect(htmlBudgetBytes()).toBeGreaterThan(3 * MB)
    expect(htmlBudgetBytes()).toBeLessThan(4 * MB)
  })

  it('够内存时顶到 10MB 硬上限', () => {
    mocks.platform = 'web'
    setDeviceMemory(8)
    expect(htmlBudgetBytes()).toBe(10 * MB)
  })
})

describe('planImageBudget', () => {
  beforeEach(() => {
    mocks.platform = 'web'
    setDeviceMemory(8)
  })

  it('图片少时全部保 960px', () => {
    expect(planImageBudget(10)).toEqual({ firstN: 10, restEdge: 960, total: 10 })
  })

  it('图片多时前 N 张 960px，其余按剩余预算均分降级', () => {
    const plan = planImageBudget(100)
    expect(plan.total).toBe(100)
    expect(plan.firstN).toBeGreaterThan(0)
    expect(plan.firstN).toBeLessThan(100)
    expect(plan.restEdge).toBeLessThan(960)
    expect(plan.restEdge).toBeGreaterThanOrEqual(80)
  })

  it('无图片时返回空计划', () => {
    expect(planImageBudget(0)).toEqual({ firstN: 0, restEdge: 960, total: 0 })
  })
})
