import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  platform: 'web',
  fromData: vi.fn(() => new Promise(() => {})),
}))

vi.mock('@capgo/capacitor-pdf-generator', () => ({
  PdfGenerator: { fromData: mocks.fromData },
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => mocks.platform },
}))

import {
  derivePdfFilename,
  deviceBudgetMb,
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
  truncateForExport,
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
      const node = document.createElement('div')
      node.innerHTML = '<p>只有正文，没有图片</p>'
      const pending = generateMarkdownPdf(node, 'a.pdf')
      const assertion = expect(pending).rejects.toBeInstanceOf(PdfExportTimeoutError)
      await vi.advanceTimersByTimeAsync(60_000 * 2 + 5_000)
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
  it('弱打印设备取 10Mpx，现代设备取 40Mpx', () => {
    mocks.platform = 'android'
    setDeviceMemory(4)
    setUserAgent('Mozilla/5.0 (Linux; Android 10; CLT-AL01) Chrome/114.0.0.0')
    expect(imagePixelBudget()).toBe(10_000_000)
    setUserAgent('Mozilla/5.0 (Linux; Android 15; Pixel) Chrome/150.0.0.0')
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

describe('页数包线与硬截断（负责人：超包线硬截前 N 页，不报错）', () => {
  it('弱设备页数包线小于等于现代设备', () => {
    mocks.platform = 'android'
    setDeviceMemory(4)
    setUserAgent('Mozilla/5.0 (Linux; Android 10; CLT-AL01) Chrome/114.0.0.0')
    const weak = exportPageBudget()
    setDeviceMemory(8)
    setUserAgent('Mozilla/5.0 (Linux; Android 15; Pixel) Chrome/150.0.0.0')
    expect(weak).toBeLessThanOrEqual(exportPageBudget())
  })

  it('未超包线时不截断', () => {
    const { preview, clone, previewContent } = makeBlockPair(3, 100)
    const result = truncateForExport(preview, clone, 5)
    expect(result.truncated).toBe(false)
    expect(clone.querySelector('.markdown-body')?.children.length).toBe(3)
    expect(previewContent.children.length).toBe(3)
  })

  it('超过包线时只截导出克隆体，不动预览', () => {
    const { preview, clone, previewContent, cloneContent } = makeBlockPair(10, 1000)
    const result = truncateForExport(preview, clone, 2)
    expect(result.truncated).toBe(true)
    expect(cloneContent.children.length).toBeGreaterThanOrEqual(1)
    expect(cloneContent.children.length).toBeLessThan(10)
    expect(previewContent.children.length).toBe(10)
    expect(preview.querySelector('.markdown-body')?.children.length).toBe(10)
  })
})

function makeBlockPair(count: number, blockHeight: number) {
  const preview = document.createElement('div')
  const previewContent = document.createElement('div')
  previewContent.className = 'markdown-body'
  const clone = document.createElement('div')
  const cloneContent = document.createElement('div')
  cloneContent.className = 'markdown-body'
  for (let index = 0; index < count; index += 1) {
    const block = document.createElement('p')
    Object.defineProperty(block, 'offsetHeight', { value: blockHeight, configurable: true })
    previewContent.appendChild(block)
    cloneContent.appendChild(document.createElement('p'))
  }
  Object.defineProperty(preview, 'clientWidth', { value: 390, configurable: true })
  preview.appendChild(previewContent)
  clone.appendChild(cloneContent)
  return { preview, clone, previewContent, cloneContent }
}
