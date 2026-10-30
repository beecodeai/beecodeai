import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  platform: 'web',
  fromData: vi.fn(() => new Promise(() => {})),
  getInfo: vi.fn(),
}))

vi.mock('@capgo/capacitor-pdf-generator', () => ({
  PdfGenerator: { fromData: mocks.fromData },
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => mocks.platform,
    isNativePlatform: () => mocks.platform !== 'web',
  },
}))

vi.mock('@capgo/capacitor-device-info', () => ({
  DeviceInfo: { getInfo: mocks.getInfo },
}))

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  buildBoundedContent,
  derivePdfFilename,
  exportPageBudget,
  exportTimeoutMs,
  flattenCodeBlocks,
  generateMarkdownPdf,
  htmlBudgetBytes,
  imagePixelBudget,
  isValidPdfBase64,
  measureBodyBytes,
  PdfExportTimeoutError,
  planImageBudget,
  prepareContainerForExport,
  resolveDeviceTier,
  selectKeptBlocks,
  setDeviceTierForTests,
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

describe('htmlBudgetBytes（按缓存档位）', () => {
  it('低档取弱设备实测安全点 3.5MB', () => {
    setDeviceTierForTests('low')
    expect(htmlBudgetBytes()).toBe(3.5 * MB)
  })

  it('高档顶到 10MB 硬上限', () => {
    setDeviceTierForTests('high')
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
describe('正文 HTML 预算（measureBodyBytes / flattenCodeBlocks / prepareContainerForExport）', () => {
  function containerWith(html: string): HTMLElement {
    const root = document.createElement('div')
    root.className = 'flex-1 overflow-auto'
    root.innerHTML = html
    return root
  }

  it('measureBodyBytes 去掉图片后的字节数', () => {
    const node = containerWith('<p>正文</p><img src="data:image/jpeg;base64,AAAA">')
    const withImg = node.innerHTML.length
    expect(measureBodyBytes(node)).toBeLessThan(withImg)
    expect(measureBodyBytes(node)).toBeGreaterThan(0)
    // 不修改原节点
    expect(node.querySelector('img')).not.toBeNull()
  })

  it('measureBodyBytes 按 UTF-8 字节计量中文正文（不是 UTF-16 码元数）', () => {
    const node = containerWith('<p>中文正文内容</p>')
    expect(measureBodyBytes(node)).toBe(new TextEncoder().encode(node.innerHTML).length)
    expect(measureBodyBytes(node)).toBeGreaterThan(node.innerHTML.length)
  })

  it('flattenCodeBlocks 把 Shiki 高亮 <pre> 压平成纯文本', () => {
    const node = containerWith(
      '<pre class="shiki"><code><span style="color:#ff0000">const</span> x = 1</code></pre>',
    )
    expect(node.innerHTML).toContain('style="color:#ff0000"')
    flattenCodeBlocks(node)
    expect(node.innerHTML).not.toContain('color:#ff0000')
    expect(node.textContent).toContain('const x = 1')
  })

  it('准备导出时正文超阈值才关 Shiki（压平代码块）', () => {
    // 32KB 代码块在高亮后远小于 6MB 阈值：保留高亮
    const small = containerWith('<pre class="shiki"><code>const x = 1</code></pre>')
    expect(prepareContainerForExport(small).innerHTML).toContain('class="shiki"')
  })

  it('planImageBudget 支持传入实测图片预算，且不设硬性尺寸下限', () => {
    const tiny = planImageBudget(100, 100 * 1024)
    expect(tiny.firstN).toBe(0)
    expect(tiny.restEdge).toBeGreaterThanOrEqual(1)
    expect(tiny.restEdge).toBeLessThan(80)
  })
})
describe('导出超时（插件挂起不永久卡住）', () => {
  it('插件一直不返回时，两次 60s 超时后抛 PdfExportTimeoutError', async () => {
    vi.useFakeTimers()
    try {
      mocks.platform = 'android'
      const node = document.createElement('div')
      node.innerHTML = '<p>只有正文，没有图片</p>'
      const pending = generateMarkdownPdf(node, 'a.pdf')
      const assertion = expect(pending).rejects.toBeInstanceOf(PdfExportTimeoutError)
      // 分步推进：先让 v2 的异步组装走到 raceTimeout，再触发 60s 超时。
      await vi.advanceTimersByTimeAsync(60_000)
      await vi.advanceTimersByTimeAsync(60_000)
      await vi.advanceTimersByTimeAsync(5_000)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })
})
describe('空白 PDF 不重复调用插件', () => {
  it('generateOnce 返回空白时每轮只调一次插件（3 轮共 3 次，而非 6 次）', async () => {
    mocks.fromData.mockReset()
    mocks.fromData.mockResolvedValue({ type: 'share', completed: true })
    mocks.platform = 'android'
    const node = document.createElement('div')
    node.innerHTML = '<p>正文</p>'
    const result = await generateMarkdownPdf(node, 'a.pdf')
    expect(result.base64).toBeNull()
    expect(mocks.fromData).toHaveBeenCalledTimes(3)
  })
})

describe('isValidPdfBase64（返回 PDF 校验：%PDF 头 + 页数 ≥1）', () => {
  it('拒绝过短内容与无 %PDF 头', () => {
    expect(isValidPdfBase64('')).toBe(false)
    expect(isValidPdfBase64('A'.repeat(4096))).toBe(false)
    expect(isValidPdfBase64(btoa(`not a pdf${'x'.repeat(4096)}`))).toBe(false)
  })

  it('拒绝没有页对象的 PDF', () => {
    expect(isValidPdfBase64(btoa(`%PDF-1.4\n${'x'.repeat(4096)}`))).toBe(false)
  })

  it('接受含至少一个 /Type /Page 的 PDF', () => {
    const pdf = `%PDF-1.4\n1 0 obj<</Type/Page>>endobj\n${'x'.repeat(4096)}`
    expect(isValidPdfBase64(btoa(pdf))).toBe(true)
  })
})

describe('imagePixelBudget（图片解码像素主控约束）', () => {
  it('低档 10Mpx，高档 40Mpx', () => {
    setDeviceTierForTests('low')
    expect(imagePixelBudget()).toBe(10_000_000)
    setDeviceTierForTests('high')
    expect(imagePixelBudget()).toBe(40_000_000)
  })
})

describe('exportTimeoutMs（超时按内容量放大，避免把慢误判为卡死）', () => {
  it('随 HTML 字节线性增长并有 5 分钟上限', () => {
    expect(exportTimeoutMs(0)).toBe(60_000)
    expect(exportTimeoutMs(2 * MB)).toBe(240_000)
    expect(exportTimeoutMs(100 * MB)).toBe(300_000)
  })
})

describe('页数包线', () => {
  it('低档 80，高档 200', () => {
    setDeviceTierForTests('low')
    expect(exportPageBudget()).toBe(80)
    setDeviceTierForTests('high')
    expect(exportPageBudget()).toBe(200)
  })
})

describe('resolveDeviceTier（明确充足才高档，其余低档）', () => {
  beforeEach(() => {
    mocks.getInfo.mockReset()
    setUserAgent('')
  })

  it('Web：deviceMemory >= 8 高档，否则/取不到低档', async () => {
    mocks.platform = 'web'
    setDeviceMemory(8)
    await expect(resolveDeviceTier()).resolves.toBe('high')
    setDeviceMemory(4)
    await expect(resolveDeviceTier()).resolves.toBe('low')
    setDeviceMemory(undefined)
    await expect(resolveDeviceTier()).resolves.toBe('low')
  })

  it('Android：内存 >= 8GB 且 WebView >= 115 且无压力才高档', async () => {
    mocks.platform = 'android'
    setUserAgent('Mozilla/5.0 (Linux; Android 13) Chrome/150.0.0.0')
    mocks.getInfo.mockResolvedValue({
      platform: 'android',
      memory: { totalBytes: 12 * 1024 ** 3, lowMemory: false },
    })
    await expect(resolveDeviceTier()).resolves.toBe('high')
    // 内存大但引擎旧 → 低
    setUserAgent('Mozilla/5.0 (Linux; Android 10) Chrome/114.0.0.0')
    await expect(resolveDeviceTier()).resolves.toBe('low')
    // 内存大、引擎新，但有内存压力 → 低
    setUserAgent('Mozilla/5.0 (Linux; Android 13) Chrome/150.0.0.0')
    mocks.getInfo.mockResolvedValue({
      platform: 'android',
      memory: { totalBytes: 12 * 1024 ** 3, lowMemory: true },
    })
    await expect(resolveDeviceTier()).resolves.toBe('low')
  })

  it('iOS：内存 >= 8GB 且 iOS >= 16 才高档', async () => {
    mocks.platform = 'ios'
    mocks.getInfo.mockResolvedValue({ platform: 'ios', memory: { totalBytes: 8 * 1024 ** 3 } })
    setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')
    await expect(resolveDeviceTier()).resolves.toBe('high')
    setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X)')
    await expect(resolveDeviceTier()).resolves.toBe('low')
  })

  it('插件报错/字段缺失 → 低档', async () => {
    mocks.platform = 'android'
    mocks.getInfo.mockRejectedValue(new Error('boom'))
    await expect(resolveDeviceTier()).resolves.toBe('low')
    mocks.getInfo.mockResolvedValue({ platform: 'android', memory: {} })
    setUserAgent('Mozilla/5.0 (Linux; Android 13) Chrome/150.0.0.0')
    await expect(resolveDeviceTier()).resolves.toBe('low')
  })
})

describe('selectKeptBlocks（累计位置取最大可行前缀）', () => {
  it('取 bottom <= maxHeight 的最大前缀', () => {
    expect(selectKeptBlocks([100, 200, 300], 250)).toBe(2)
    expect(selectKeptBlocks([100, 200, 300], 300)).toBe(3)
    expect(selectKeptBlocks([100, 200, 300], 1000)).toBe(3)
  })

  it('首块就超预算时至少保留 1 块（交给分页处理）', () => {
    expect(selectKeptBlocks([500, 600], 300)).toBe(1)
  })

  it('空内容返回 0', () => {
    expect(selectKeptBlocks([], 300)).toBe(0)
  })
})

describe('diff 打印布局（测量 iframe 与打印同一套 CSS）', () => {
  it('printCss 的 diff 折行规则在顶层，不受 @media print 限制', () => {
    const printCss = readFileSync(
      resolve(process.cwd(), 'src/components/attachment-preview/print-document.css'),
      'utf8',
    )
    expect(printCss).toContain('.diff-scroll')
    expect(printCss).toContain('.diff-review')
    expect(printCss).toContain('.diff-review-text')
    expect(printCss).toContain('.diff-source')
    const printBlocks = printCss.match(/@media print\s*\{[^}]*\}/g) ?? []
    expect(printBlocks.join('\n')).not.toContain('.diff-scroll')
  })

  it('buildBoundedContent 实际测量时保留 diff 块', async () => {
    const container = document.createElement('div')
    container.innerHTML = [
      '<div class="markdown-body">',
      '<div class="diff-scroll"><div class="diff-review">',
      `<div class="diff-review-row"><span class="diff-review-text">${'x'.repeat(200)}</span></div>`,
      '</div></div>',
      '<p>after</p>',
      '</div>',
    ].join('')
    const result = await buildBoundedContent(container, 2, '')
    expect(result.html).toContain('diff-review')
    expect(result.exportedPages).toBeGreaterThanOrEqual(1)
  })

  it('buildBoundedContent 测量原文模式时保留 diff-source', async () => {
    const container = document.createElement('div')
    container.innerHTML = [
      '<div class="markdown-body">',
      '<div class="diff-scroll"><div class="diff-source">',
      `<pre><code>${'+'.repeat(10)} ${'x'.repeat(200)}</code></pre>`,
      '</div></div>',
      '<p>after</p>',
      '</div>',
    ].join('')
    const result = await buildBoundedContent(container, 2, '')
    expect(result.html).toContain('diff-source')
    expect(result.exportedPages).toBeGreaterThanOrEqual(1)
  })
})
