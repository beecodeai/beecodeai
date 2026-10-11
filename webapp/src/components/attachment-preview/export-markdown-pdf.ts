import printCss from './print-document.css?inline'

/**
 * Markdown 文档 → PDF 导出（第一期：单次导出，不做分片）。
 *
 * 预算链路（见任务 #44035 提案 v80）：
 *   设备分类 → App 上限 M → 单次 HTML 上限 H = min(10MB, (M−192)/16.8)
 *   → 图片预算 I = H − 正文 HTML
 *   → 90/10：前 N 张 960px（N = floor(0.9×I / 254KB)），其余按剩余预算均分反推边长
 *   → 单次调用原生插件；返回空白则预算减半重试（≤3 轮）。
 *
 * 绝不丢图：单图失败保留占位并计数。
 */

import { Capacitor } from '@capacitor/core'

/** 高熵（噪声类）960px 图实测 base64 字节数，作为分档基准。 */
const IMAGE_BYTES_AT_960 = 254 * 1024
/** 单次 HTML 硬上限：实测 12.48MB 成功 / 14.97MB 静默空白，取 10MB 保守。 */
const HTML_HARD_CAP_BYTES = 10 * 1024 * 1024
/** 峰值斜率：实测每 1MB HTML 抬升约 16.8MB 峰值。 */
const PEAK_MB_PER_HTML_MB = 16.8
/** 地板：App 基线 + 预览 + 一次打印。 */
const FLOOR_MB = 192
/** 未实测正文时的兜底预留（仅 planImageBudget 直接调用时使用）。 */
const BODY_RESERVE_BYTES = 0.3 * 1024 * 1024
const READABLE_EDGE = 960
const MIN_VALID_PDF_BYTES = 2048
/** 单次原生插件调用超时；超时先自动重试一次，仍超时则失败（避免 exporting 永久为 true）。 */
const EXPORT_CALL_TIMEOUT_MS = 60_000
/** 单张图片抓取超时，避免网络挂起导致整个导出卡死。 */
const IMAGE_FETCH_TIMEOUT_MS = 15_000

/** 给任意 Promise 加超时；超时 reject。 */
function raceTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}超时（${ms / 1000}s）`)), ms)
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

/** 导出超时错误：调用方据此提示用户并复位状态。 */
export class PdfExportTimeoutError extends Error {
  constructor(ms: number) {
    super(`导出超时（${ms / 1000}s）`)
    this.name = 'PdfExportTimeoutError'
  }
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

function deviceMemoryGb(): number {
  const value = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  // 取不到设备内存时按提案取 300MB 档（3GB），而不是中间档。
  return typeof value === 'number' && value > 0 ? value : 3
}

/** 打印能力偏弱的设备（Android ≤10 / WebView ≤114）。 */
function isWeakPrintDevice(): boolean {
  return deviceClassCapMb() !== Number.POSITIVE_INFINITY
}

/**
 * 正文 HTML 上限：弱设备（华为档）关 Shiki 后 ≤2MB，现代设备 ≤6MB。
 * 超过则必须关掉 Shiki 高亮后再量，避免"长文本×多图"把总 HTML 顶爆。
 */
export function bodyHtmlLimitBytes(): number {
  return (isWeakPrintDevice() ? 2 : 6) * 1024 * 1024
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
 * 在长文本×多图组合下渲染进程重启），因此按设备类别再压一档。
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

/** 当前设备允许的 App 峰值上限（经验预算，非系统读数）。 */
export function deviceBudgetMb(): number {
  return Math.min(ramTierMb(), deviceClassCapMb())
}

/** 单次导出的 HTML 上限（字节）。 */
export function htmlBudgetBytes(): number {
  const mb = Math.min(10, Math.max(0.5, (deviceBudgetMb() - FLOOR_MB) / PEAK_MB_PER_HTML_MB))
  return Math.min(HTML_HARD_CAP_BYTES, mb * 1024 * 1024)
}

/** 90/10 分配：前 N 张保 960px，其余按剩余预算均分反推边长。 */
export function planImageBudget(count: number, measuredImageBudget?: number): ImageBudget {
  if (count <= 0) return { firstN: 0, restEdge: READABLE_EDGE, total: 0 }
  const imageBudget = Math.max(0, measuredImageBudget ?? htmlBudgetBytes() - BODY_RESERVE_BYTES)
  if (count * IMAGE_BYTES_AT_960 <= imageBudget) {
    return { firstN: count, restEdge: READABLE_EDGE, total: count }
  }
  const firstN = Math.max(0, Math.floor((0.9 * imageBudget) / IMAGE_BYTES_AT_960))
  const restCount = count - firstN
  if (restCount <= 0) return { firstN: count, restEdge: READABLE_EDGE, total: count }
  const restBytes = Math.max(0, imageBudget - firstN * IMAGE_BYTES_AT_960) / restCount
  // 不做硬性尺寸下限：其余图片按剩余预算均分反推边长（只防 0），与已批准方案一致。
  const restEdge = Math.min(
    READABLE_EDGE,
    Math.max(1, Math.floor(READABLE_EDGE * Math.sqrt(restBytes / IMAGE_BYTES_AT_960))),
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

/** 把一张图降采样到 maxEdge 并编码为 JPEG data URL；失败返回 null。 */
async function downsampleToDataUrl(src: string, maxEdge: number): Promise<string | null> {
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
    return dataUrl
  } catch (cause) {
    console.warn('[export-pdf] image downsample failed:', cause)
    return null
  }
}

/**
 * 克隆已渲染的文档 DOM，按预算处理图片，拼成自包含 HTML。
 * 返回 HTML 与失败的图片数（失败图保留占位，绝不丢图）。
 */
/** 去掉图片后序列化正文 HTML 的字节数（正文含 Shiki 高亮膨胀）。 */
export function measureBodyBytes(clone: HTMLElement): number {
  const stripped = clone.cloneNode(true) as HTMLElement
  for (const image of Array.from(stripped.querySelectorAll('img'))) image.remove()
  // 必须按 UTF-8 字节数计：中文正文一个汉字 .length=1 但 UTF-8 是 3 字节，
  // 而插件 loadDataWithBaseURL(..., "UTF-8") 按字节处理。用 .length 会严重低估正文。
  return new TextEncoder().encode(stripped.innerHTML).length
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

export async function buildExportHtml(
  prepared: HTMLElement,
  budget: ImageBudget,
  scale = 1,
  appCss = collectAppCss(),
): Promise<{ html: string; failedImages: number }> {
  const clone = prepared
  const images = Array.from(clone.querySelectorAll('img'))
  let failedImages = 0
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index] as HTMLImageElement
    const source = image.getAttribute('src')
    if (!source) continue
    const targetEdge = index < budget.firstN ? READABLE_EDGE : budget.restEdge
    const dataUrl = await downsampleToDataUrl(source, Math.max(1, Math.floor(targetEdge * scale)))
    if (dataUrl) {
      image.setAttribute('src', dataUrl)
    } else {
      failedImages += 1
      image.replaceWith(placeholderFor(image))
      continue
    }
    // 预览图被包在「点击预览」的 <button> 里，而 print 样式会隐藏所有 button —— 必须先把图片
    // 从 button 中解包，否则导出 PDF 里图片全被隐藏；顺带去掉预览用的 max-height 内联样式，
    // 以及离屏打印视口下会让图片永不加载的 lazy/async 标记。
    const wrapper = image.parentElement
    if (wrapper && wrapper.tagName === 'BUTTON') {
      wrapper.replaceWith(image)
    }
    image.removeAttribute('style')
    image.removeAttribute('srcset')
    image.removeAttribute('loading')
    image.removeAttribute('decoding')
  }
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${appCss}\n${printCss}</style></head><body>${clone.outerHTML}</body></html>`
  return { html, failedImages }
}

function placeholderFor(image: HTMLImageElement): HTMLElement {
  const placeholder = document.createElement('p')
  placeholder.textContent = image.getAttribute('alt') || '（图片加载失败）'
  return placeholder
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
  if (!base64 || base64.length < MIN_VALID_PDF_BYTES) return null
  return base64
}

export interface ExportPdfResult {
  base64: string | null
  failedImages: number
  attempts: number
}

/**
 * 单次导出：按预算生成 HTML → 插件 → 空白则预算减半重试（≤3 轮）。
 * 返回 base64 PDF 或 null（全部重试仍空白）。
 */
export async function generateMarkdownPdf(
  container: HTMLElement,
  fileName: string,
): Promise<ExportPdfResult> {
  // 样式只收集一次：总 HTML = 样式 + 正文 + 图，图片预算必须把样式字节也扣掉。
  const appCss = collectAppCss()
  const cssBytes = new TextEncoder().encode(appCss).length
  let scale = 1
  let failedImages = 0
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    // 每轮都从原 container 重新准备：上一轮已把 src 换成 data URL、失败图换成占位、
    // button 已解包，复用会二次编码损失且 failedImages 少计。
    const prepared = prepareContainerForExport(container)
    const bodyBytes = measureBodyBytes(prepared)
    const imageBudget = Math.max(0, htmlBudgetBytes() - bodyBytes - cssBytes)
    const count = prepared.querySelectorAll('img').length
    const budget = planImageBudget(count, imageBudget)
    const built = await buildExportHtml(prepared, budget, scale, appCss)
    failedImages = built.failedImages
    // 超时先自动重试一次；两次都超时则直接失败，不再降级重试（避免长时间无响应）。
    let base64: string | null = null
    let timedOut = false
    for (let retry = 0; retry < 2 && base64 === null; retry += 1) {
      try {
        base64 = await raceTimeout(
          generateOnce(built.html, fileName),
          EXPORT_CALL_TIMEOUT_MS,
          '导出',
        )
      } catch (cause) {
        if (!(cause instanceof Error) || !cause.message.includes('超时')) throw cause
        timedOut = true
      }
    }
    if (base64) return { base64, failedImages, attempts: attempt }
    if (timedOut) throw new PdfExportTimeoutError(EXPORT_CALL_TIMEOUT_MS)
    scale *= 0.5
  }
  return { base64: null, failedImages, attempts: 3 }
}
