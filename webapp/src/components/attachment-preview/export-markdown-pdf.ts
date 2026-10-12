import printCss from './print-document.css?inline'

/**
 * Markdown 文档 → PDF 导出（第一期：单次导出，不做分片）。
 *
 * 预算口径（见任务 #44035 的华为/小米真机标定）：
 *   1. 内存峰值主要由「渲染内容量」驱动——文本页数 + 图片解码像素；
 *      HTML 字节是必须满足的硬约束（插件 loadDataWithBaseURL 溢出会静默返回空白 PDF）。
 *   2. 因此本模块在调用插件前，按「实际编码字节」和「实际解码像素」双重收敛图片，
 *      并在插件返回后校验 PDF 头与页数。
 *
 * 设备分档（实测）：
 *   - 弱打印设备（Android ≤10 或 WebView ≤114，如华为 P20 Pro / WV114）：
 *     单次真实导出 30 图（12×960 + 其余小图，总 HTML ≈3.4MB）峰值约 597MB（app+renderer PSS），
 *     低于观测到的崩溃区（≥800MB）。取 HTML ≤3.5MB、图片解码像素 ≤10Mpx。
 *   - 现代设备：HTML 硬上限实测 12.48MB 成功 / 14.97MB 静默空白，取 10MB；像素 ≤40Mpx。
 *
 * 绝不丢图：单图失败保留占位并计数。
 */

import { Capacitor } from '@capacitor/core'

/** 初始估计用：高熵 960px 图的经验字节数；实际以编码结果为准。 */
const IMAGE_BYTES_AT_960 = 254 * 1024
/** HTML 硬上限：实测 12.48MB 成功 / 14.97MB 静默空白，取 10MB 保守。 */
const HTML_HARD_CAP_BYTES = 10 * 1024 * 1024
/** 弱打印设备的单次 HTML 上限（实测安全点，见文件头）。 */
const WEAK_HTML_BUDGET_BYTES = 3.5 * 1024 * 1024
/** 图片解码像素上限（Mpx 级，主控峰值内存）。 */
const WEAK_IMAGE_PIXEL_BUDGET = 10_000_000
const MODERN_IMAGE_PIXEL_BUDGET = 40_000_000
/** body 文本在嵌入前的预留（<img> 标签等标记），从 HTML 预算中扣除。 */
const MARKUP_RESERVE_BYTES = 64 * 1024
const READABLE_EDGE = 960
const MIN_VALID_PDF_BYTES = 2048
/** 单次原生插件调用超时基线；实际超时按内容量放大（见 exportTimeoutMs）。 */
const EXPORT_CALL_TIMEOUT_MS = 60_000
/** 单张图片抓取超时，避免网络挂起导致整个导出卡死。 */
const IMAGE_FETCH_TIMEOUT_MS = 15_000

/**
 * 单次打印耗时随内容量增长（实测华为 WV114 约 2MB HTML 文本 ≈89s）。
 * 超时按 HTML 字节放大，避免把"慢"误判成"卡死"；上限 5 分钟。
 */
export function exportTimeoutMs(htmlBytes: number): number {
  const mb = Math.max(0, htmlBytes) / (1024 * 1024)
  return Math.min(300_000, EXPORT_CALL_TIMEOUT_MS + Math.round(mb * 90_000))
}

/** 导出超时错误：调用方据此提示用户并复位状态。 */
export class PdfExportTimeoutError extends Error {
  constructor(ms: number) {
    super(`导出超时（${ms / 1000}s）`)
    this.name = 'PdfExportTimeoutError'
  }
}

/** 给任意 Promise 加超时；超时抛 PdfExportTimeoutError。 */
function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new PdfExportTimeoutError(ms)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** 预览文件名派生 PDF 名：.md/.markdown 替换为 .pdf，其余追加 .pdf。 */
export function derivePdfFilename(filename: string): string {
  const trimmed = (filename ?? '').trim() || 'document'
  if (/\.(md|markdown)$/i.test(trimmed)) return trimmed.replace(/\.(md|markdown)$/i, '.pdf')
  return `${trimmed}.pdf`
}

export interface ImageBudget {
  firstN: number
  restEdge: number
  total: number
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length
}

function deviceMemoryGb(): number {
  const value = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  // 取不到设备内存时按 3GB 档兜底（弱档），而不是中间档。
  return typeof value === 'number' && value > 0 ? value : 3
}

/** 打印能力偏弱的设备（Android ≤10 / WebView ≤114）。 */
export function isWeakPrintDevice(): boolean {
  return deviceClassCapMb() !== Number.POSITIVE_INFINITY
}

function ramTierMb(): number {
  const gb = deviceMemoryGb()
  if (gb <= 3) return 300
  if (gb <= 4) return 400
  if (gb <= 6) return 600
  return 800
}

/**
 * Android ≤10 或 WebView ≤114 的打印能力明显更弱（实测华为 P20 Pro / WebView 114
 * 在长文本×多图组合下渲染进程重启），因此单独压一档。
 */
function deviceClassCapMb(): number {
  if (Capacitor.getPlatform() !== 'android') return Number.POSITIVE_INFINITY
  const ua = navigator.userAgent
  const androidMatch = /Android (\d+)/.exec(ua)
  const webviewMatch = /Chrome\/(\d+)/.exec(ua)
  const androidVersion = androidMatch ? Number(androidMatch[1]) : 99
  const webviewVersion = webviewMatch ? Number(webviewMatch[1]) : 999
  if (androidVersion <= 10 || webviewVersion <= 114) return 250
  return Number.POSITIVE_INFINITY
}

/** 当前设备的经验内存预算（仅用于分类与日志；真正的约束是 HTML/像素预算）。 */
export function deviceBudgetMb(): number {
  return Math.min(ramTierMb(), deviceClassCapMb())
}

/** 正文（含 Shiki 高亮）的 HTML 上限：超了就关高亮再量。 */
export function bodyHtmlLimitBytes(): number {
  return (isWeakPrintDevice() ? 2 : 6) * 1024 * 1024
}

/** 单次导出的 HTML 上限（字节），按设备类别取实测安全点。 */
export function htmlBudgetBytes(): number {
  const cap = isWeakPrintDevice() ? WEAK_HTML_BUDGET_BYTES : HTML_HARD_CAP_BYTES
  return Math.min(HTML_HARD_CAP_BYTES, cap)
}

/** 单次导出的图片解码像素上限（像素数）。 */
export function imagePixelBudget(): number {
  return isWeakPrintDevice() ? WEAK_IMAGE_PIXEL_BUDGET : MODERN_IMAGE_PIXEL_BUDGET
}

/**
 * 单次导出的页数包线（业务口径：超过 ~100 页的纯文本属异常输入）。
 * 弱设备更保守；超出时硬截断到前 N 页并在界面告知，而不报错、不崩、不分片。
 */
const WEAK_MAX_EXPORT_PAGES = 80
const MODERN_MAX_EXPORT_PAGES = 200
/**
 * 预览 CSS px / 打印页 的经验换算，按设备类别分别标定（实测 1MB 长文本）：
 *   华为 WV114：约 708 px/页；小米 WV150：约 266 px/页（两机打印排版宽度不同）。
 * 全局取 min（266）会把华为正常文档过度截断，故按类别取值。
 * 根治方案：给导出 HTML 固定 A4 版心宽度后再测量（见任务评论），届时可去掉本常量。
 */
const WEAK_PREVIEW_PX_PER_PAGE = 708
const MODERN_PREVIEW_PX_PER_PAGE = 266

export function exportPageBudget(): number {
  return isWeakPrintDevice() ? WEAK_MAX_EXPORT_PAGES : MODERN_MAX_EXPORT_PAGES
}

/** 当前设备的「预览 px / 页」换算（按类别标定）。 */
export function previewPxPerPage(): number {
  return isWeakPrintDevice() ? WEAK_PREVIEW_PX_PER_PAGE : MODERN_PREVIEW_PX_PER_PAGE
}

/**
 * 硬截断（负责人确认「就硬截」）：用预览里顶层块的累计高度估算 A4 页数，
 * 超过包线时只保留前 N 页对应的顶层块（不截行、不切坏表格）。
 * 预览比 A4 窄，按面积换算偏保守；只在「导出用的克隆体」上截，不动预览界面。
 */
export function truncateForExport(
  preview: HTMLElement,
  prepared: HTMLElement,
  maxPages: number,
): { truncated: boolean; estimatedPages: number; exportedPages: number } {
  const previewContent = preview.querySelector('.markdown-body') ?? preview
  const cloneContent = prepared.querySelector('.markdown-body') ?? prepared
  const blocks = Array.from(previewContent.children) as HTMLElement[]
  const cloneBlocks = Array.from(cloneContent.children)
  const totalHeight = blocks.reduce((sum, block) => sum + block.offsetHeight, 0)
  const pxPerPage = previewPxPerPage()
  const estimatedPages = Math.max(1, Math.ceil(totalHeight / pxPerPage))
  if (estimatedPages <= maxPages) {
    return { truncated: false, estimatedPages, exportedPages: estimatedPages }
  }
  const safeHeight = maxPages * pxPerPage
  let accumulated = 0
  let limit = 0
  for (const block of blocks) {
    accumulated += block.offsetHeight
    if (accumulated > safeHeight) break
    limit += 1
  }
  limit = Math.max(1, limit)
  for (let index = limit; index < cloneBlocks.length; index += 1) cloneBlocks[index].remove()
  return { truncated: true, estimatedPages, exportedPages: Math.min(estimatedPages, maxPages) }
}

/**
 * 90/10 分配：前 N 张保 960px，其余按剩余预算均分反推边长。
 * bytesAtReadable 只作初始估计；实际字节在 buildExportHtml 中收敛。
 */
export function planImageBudget(
  count: number,
  imageBudget: number = htmlBudgetBytes(),
  bytesAtReadable: number = IMAGE_BYTES_AT_960,
): ImageBudget {
  if (count <= 0) return { firstN: 0, restEdge: READABLE_EDGE, total: 0 }
  const safeBytes = Math.max(1, bytesAtReadable)
  const budget = Math.max(0, imageBudget)
  if (count * safeBytes <= budget) {
    return { firstN: count, restEdge: READABLE_EDGE, total: count }
  }
  const firstN = Math.max(0, Math.min(count, Math.floor((0.9 * budget) / safeBytes)))
  const restCount = count - firstN
  if (restCount <= 0) return { firstN: count, restEdge: READABLE_EDGE, total: count }
  const restBytes = Math.max(0, budget - firstN * safeBytes) / restCount
  // 不做硬性尺寸下限：其余图片按剩余预算均分反推边长（只防 0），与已批准方案一致。
  const restEdge = Math.min(
    READABLE_EDGE,
    Math.max(1, Math.floor(READABLE_EDGE * Math.sqrt(restBytes / safeBytes))),
  )
  return { firstN, restEdge, total: count }
}

/** 收集当前文档同源样式，供隐藏 WebView 使用（Tailwind/shadcn 的样式都在这里）。 */
function collectAppCss(): string {
  let css = ''
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) css += `${rule.cssText}\n`
    } catch {
      // 跨源样式表读不到 rules，跳过。
    }
  }
  return css
}

async function fetchBlob(src: string): Promise<Blob> {
  // 'same-origin'（而非 'include'）：跨域图片通常只回 `Access-Control-Allow-Origin: *`，
  // 带 credentials 会被 CORS 拒绝。App 源是 http://localhost，Server 附件是跨域 URL，
  // 因此依赖"签名 URL 已带授权"而非 Cookie；若将来有需要 Cookie 的图，需换专门通道。
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(src, { credentials: 'same-origin', signal: controller.signal })
    if (!response.ok) throw new Error(`image fetch ${response.status}`)
    return await response.blob()
  } finally {
    clearTimeout(timer)
  }
}

interface EncodedImage {
  dataUrl: string
  bytes: number
  pixels: number
}

/** 把一张图降采样到 maxEdge 并编码为 JPEG data URL；失败返回 null。 */
async function downsampleToDataUrl(src: string, maxEdge: number): Promise<EncodedImage | null> {
  try {
    const blob = await fetchBlob(src)
    const bitmap = await createImageBitmap(blob)
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) return null
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, width, height)
    context.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
    const dataUrl = canvas.toDataURL('image/jpeg', 0.8)
    canvas.width = 0
    canvas.height = 0
    return { dataUrl, bytes: utf8Bytes(dataUrl), pixels: width * height }
  } catch (cause) {
    console.warn('[export-pdf] image downsample failed:', cause)
    return null
  }
}

/**
 * 去掉图片后序列化正文 HTML 的字节数（正文含 Shiki 高亮膨胀）。
 * 必须按 UTF-8 字节数计：中文正文一个汉字 .length=1 但 UTF-8 是 3 字节，
 * 而插件 loadDataWithBaseURL(..., "UTF-8") 按字节处理。用 .length 会严重低估正文。
 */
export function measureBodyBytes(clone: HTMLElement): number {
  const stripped = clone.cloneNode(true) as HTMLElement
  for (const image of Array.from(stripped.querySelectorAll('img'))) image.remove()
  return utf8Bytes(stripped.innerHTML)
}

/** 把 Shiki 高亮后的 <pre> 压平成纯文本，消除高亮膨胀。 */
export function flattenCodeBlocks(root: HTMLElement): void {
  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    const text = pre.textContent ?? ''
    const plainPre = document.createElement('pre')
    const code = document.createElement('code')
    code.textContent = text
    plainPre.appendChild(code)
    pre.replaceWith(plainPre)
  }
}

/**
 * 克隆导出容器；正文超阈值时先关 Shiki（压平代码块）再量，返回可直接内联的副本。
 */
export function prepareContainerForExport(container: HTMLElement): HTMLElement {
  const clone = container.cloneNode(true) as HTMLElement
  if (measureBodyBytes(clone) > bodyHtmlLimitBytes()) flattenCodeBlocks(clone)
  return clone
}

/** 把预览图从「点击预览」的 <button> 中解包，并去掉预览用的内联/懒加载属性。 */
function unwrapImage(image: HTMLImageElement): void {
  const wrapper = image.parentElement
  if (wrapper && wrapper.tagName === 'BUTTON') wrapper.replaceWith(image)
  image.removeAttribute('style')
  image.removeAttribute('srcset')
  image.removeAttribute('loading')
  image.removeAttribute('decoding')
}

export interface BuildExportResult {
  html: string
  failedImages: number
  /** 计划/实际图片字节，供真机证据核对预算是否被真正执行。 */
  actualImageBytes: number
  actualImagePixels: number
  encodeRounds: number
}

/**
 * 克隆已渲染的文档 DOM，按预算处理图片，拼成自包含 HTML。
 * 关键点：在调用插件前，按「实际编码字节」与「实际解码像素」收敛图片，
 * 保证最终 HTML ≤ 传入预算（而不是靠 254KB 常量估算）。
 */
export async function buildExportHtml(
  prepared: HTMLElement,
  imageBudgetBytes: number,
  pixelBudget: number,
  appCss: string,
  scale = 1,
): Promise<BuildExportResult> {
  const clone = prepared
  const images = Array.from(clone.querySelectorAll('img'))
  const sources = images.map((image) => image.getAttribute('src'))
  let failedImages = 0

  // 1) 探测：前几张按 960px 编码，估计「960px 每张字节」（取样本最大值，偏保守）。
  let bytesAtReadable = IMAGE_BYTES_AT_960
  const probeCount = Math.min(images.length, 2)
  for (let index = 0; index < probeCount; index += 1) {
    const source = sources[index]
    if (!source) continue
    const probe = await downsampleToDataUrl(source, READABLE_EDGE)
    if (probe) bytesAtReadable = Math.max(bytesAtReadable, probe.bytes)
  }

  const budget = planImageBudget(images.length, imageBudgetBytes, bytesAtReadable)
  let edges = images.map((_, index) => (index < budget.firstN ? READABLE_EDGE : budget.restEdge))
  let encoded: (EncodedImage | null)[] = []
  let actualImageBytes = 0
  let actualImagePixels = 0
  let encodeRounds = 0

  // 2) 按目标边长编码并验证；超预算则按 sqrt 比例整体缩放再编码（≤3 轮）。
  for (let round = 0; round < 3; round += 1) {
    encodeRounds = round + 1
    encoded = []
    actualImageBytes = 0
    actualImagePixels = 0
    failedImages = 0
    for (let index = 0; index < images.length; index += 1) {
      const source = sources[index]
      if (!source) {
        encoded.push(null)
        continue
      }
      const target = Math.max(1, Math.floor(edges[index] * scale))
      const item = await downsampleToDataUrl(source, target)
      if (!item) {
        encoded.push(null)
        failedImages += 1
        continue
      }
      encoded.push(item)
      actualImageBytes += item.bytes
      actualImagePixels += item.pixels
    }
    const overBytes = actualImageBytes > imageBudgetBytes
    const overPixels = actualImagePixels > pixelBudget
    if (!overBytes && !overPixels) break
    const ratio = Math.min(
      overBytes ? Math.sqrt(imageBudgetBytes / Math.max(1, actualImageBytes)) : 1,
      overPixels ? Math.sqrt(pixelBudget / Math.max(1, actualImagePixels)) : 1,
    )
    const nextEdges = edges.map((edge) => Math.max(1, Math.floor(edge * ratio * 0.97)))
    if (nextEdges.every((edge, index) => edge === edges[index])) break
    edges = nextEdges
  }

  // 3) 写回 DOM：成功的换 data URL 并解包，失败的保留占位继续（绝不丢图）。
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index]
    const item = encoded[index]
    if (!item) {
      image.replaceWith(placeholderFor(image))
      continue
    }
    image.setAttribute('src', item.dataUrl)
    unwrapImage(image)
  }

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${appCss}\n${printCss}</style></head><body>${clone.outerHTML}</body></html>`
  return { html, failedImages, actualImageBytes, actualImagePixels, encodeRounds }
}

function placeholderFor(image: HTMLImageElement): HTMLElement {
  const placeholder = document.createElement('p')
  placeholder.textContent = image.getAttribute('alt') || '（图片加载失败）'
  return placeholder
}

/**
 * 校验插件返回的 PDF：%PDF 头 + 页数 ≥1（提案要求）。
 * 插件（Skia）输出 %PDF-1.4 且页对象为明文 /Type /Page，可直接扫描。
 */
export function isValidPdfBase64(base64: string): boolean {
  if (!base64 || base64.length < MIN_VALID_PDF_BYTES) return false
  let binary: string
  try {
    binary = atob(base64)
  } catch {
    return false
  }
  if (!binary.startsWith('%PDF')) return false
  const pages = binary.match(/\/Type\s*\/Page[^s]/g)
  return !!pages && pages.length >= 1
}

async function generateOnce(html: string, fileName: string): Promise<string | null> {
  const { PdfGenerator } = await import('@capgo/capacitor-pdf-generator')
  const result = await PdfGenerator.fromData({
    data: html,
    documentSize: 'A4',
    orientation: 'portrait',
    type: 'base64',
    fileName,
  })
  if (result.type !== 'base64') return null
  const base64 = result.base64
  if (!base64) return null
  return isValidPdfBase64(base64) ? base64 : null
}

export interface ExportPdfResult {
  base64: string | null
  failedImages: number
  attempts: number
  /** 是否因超出页数包线而截断（调用方据此提示用户）。 */
  truncated: boolean
  estimatedPages: number
  exportedPages: number
}

/**
 * 单次导出：按预算生成 HTML → 插件 → 空白则整体降级重试（≤3 轮）。
 * 返回 base64 PDF 或 null（全部重试仍无效）。
 */
export async function generateMarkdownPdf(
  container: HTMLElement,
  fileName: string,
): Promise<ExportPdfResult> {
  // 样式只收集一次：总 HTML = 样式 + 正文 + 图，图片预算必须把样式字节也扣掉。
  const appCss = collectAppCss()
  const cssBytes = utf8Bytes(appCss)
  const maxPages = exportPageBudget()
  let scale = 1
  let failedImages = 0
  let truncated = false
  let estimatedPages = 1
  let exportedPages = 1
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    // 每轮都从原 container 重新准备：上一轮已把 src 换成 data URL、失败图换成占位、
    // button 已解包，复用会二次编码损失且 failedImages 少计。
    const prepared = prepareContainerForExport(container)
    const bounded = truncateForExport(container, prepared, maxPages)
    truncated = bounded.truncated
    estimatedPages = bounded.estimatedPages
    exportedPages = bounded.exportedPages
    const bodyBytes = measureBodyBytes(prepared)
    const imageBudget = Math.max(0, htmlBudgetBytes() - bodyBytes - cssBytes - MARKUP_RESERVE_BYTES)
    const built = await buildExportHtml(prepared, imageBudget, imagePixelBudget(), appCss, scale)
    failedImages = built.failedImages
    // 不能对超时做并发重试：raceTimeout 不会取消底层 fromData，重试会再起一个隐藏 WebView
    // 与尚未结束的打印同时运行，内存翻倍、更容易 OOM。因此超时只按内容量放大，仍超时则明确失败。
    let base64: string | null = null
    try {
      base64 = await raceTimeout(
        generateOnce(built.html, fileName),
        exportTimeoutMs(utf8Bytes(built.html)),
      )
    } catch (cause) {
      if (!(cause instanceof PdfExportTimeoutError)) throw cause
      throw cause
    }
    if (base64)
      return { base64, failedImages, attempts: attempt, truncated, estimatedPages, exportedPages }
    scale *= 0.5
  }
  return { base64: null, failedImages, attempts: 3, truncated, estimatedPages, exportedPages }
}
