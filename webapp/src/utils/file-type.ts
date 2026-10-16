/**
 * 附件/Workfile 预览分流 — 以 Server 返回的规范 Content-Type 为唯一依据。
 *
 * Server 的 MIME resolver 派生的 Content-Type 决定"能不能进文本预览"；
 * 文件扩展名只用于代码高亮语言提示与下载文件名，不再决定预览准入。
 */

export type PreviewDisposition =
  | 'markdown'
  | 'text'
  | 'html'
  | 'pdf'
  | 'image'
  | 'media'
  | 'spreadsheet'
  | 'delimited'
  | 'docx'
  | 'doc'
  | 'pptx'
  | 'external'

/**
 * 应用内表格 / Office 文档预览的统一判据（类型收窄），供分流与 UI 复用。
 * 这些类型都由懒加载的 office-preview-content 渲染。
 */
export function isOfficeDisposition(
  d: PreviewDisposition,
): d is 'spreadsheet' | 'delimited' | 'docx' | 'doc' | 'pptx' {
  return d === 'spreadsheet' || d === 'delimited' || d === 'docx' || d === 'doc' || d === 'pptx'
}

/** 文本型 application MIME 封闭集合：标准库返回 application/* 但内容是文本的类型。 */
const TEXT_APPLICATION_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/node',
  'application/toml',
  'application/sql',
  'application/x-sh',
  'application/x-httpd-php',
  'application/x-ndjson',
])

/** 剥离参数，取 Content-Type 主类型（如 "text/plain; charset=utf-8" → "text/plain"）。 */
export function mimeMainType(mediaType: string | null | undefined): string {
  return mediaType?.split(';')[0]?.trim().toLowerCase() ?? ''
}

function isTextualApplicationMime(main: string): boolean {
  // +json/+xml 后缀只对 application/* 生效：image/svg+xml 等图片类型不进文本预览
  return (
    TEXT_APPLICATION_MIMES.has(main) ||
    (main.startsWith('application/') && (main.endsWith('+json') || main.endsWith('+xml')))
  )
}

/**
 * 按响应 Content-Type 决定消费方式：
 * - markdown：Markdown 专用渲染
 * - text：文本/代码预览（其余全部 text/* 与封闭文本型 application/*）
 * - image：App 内图片预览（image/*，含 image/svg+xml）
 * - media：App 内视频/音频播放（video/*、audio/*）
 * - html：App 内 iframe 渲染网页（text/html）
 * - pdf：App 内 PDF.js 内嵌预览（application/pdf）
 * - spreadsheet：SheetJS 表格预览（xlsx/xls/ods/xlsb/xlsm）
 * - delimited：CSV/TSV 分隔文本，同样走表格预览
 * - external：交现有 WebView/浏览器/下载分流
 */
export function dispositionForMediaType(mediaType: string | null | undefined): PreviewDisposition {
  const main = mimeMainType(mediaType)
  if (!main) return 'external'
  if (main === 'text/markdown') return 'markdown'
  if (main === 'text/html') return 'html'
  if (main === 'application/pdf') return 'pdf'
  // 分隔文本表格必须放在 text/* 兜底之前
  if (main === 'text/csv' || main === 'text/tab-separated-values') return 'delimited'
  if (
    main === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    main === 'application/vnd.ms-excel' ||
    // 宏启用 / 二进制 Excel 与 OpenDocument 表格：SheetJS 原生支持，复用表格渲染器
    main === 'application/vnd.ms-excel.sheet.macroenabled.12' ||
    main === 'application/vnd.ms-excel.sheet.binary.macroenabled.12' ||
    main === 'application/vnd.oasis.opendocument.spreadsheet'
  )
    return 'spreadsheet'
  if (main === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    return 'docx'
  if (main === 'application/msword') return 'doc'
  if (main === 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
    return 'pptx'
  if (main.startsWith('image/')) return 'image'
  if (main.startsWith('video/') || main.startsWith('audio/')) return 'media'
  if (main.startsWith('text/')) return 'text'
  if (isTextualApplicationMime(main)) return 'text'
  return 'external'
}
