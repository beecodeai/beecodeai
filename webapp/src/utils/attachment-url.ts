/**
 * Attachment URL 构造 — 统一处理 attachment:// 协议到 HTTP URL 的转换
 *
 * 所有需要把 attachment://path 转成可访问 URL 的地方（Markdown 渲染、
 * AttachmentViewer、图片内联等）都通过此模块生成 URL，保证 ?name= 和
 * ?download=1 查询参数的一致性。
 */

import { getDaemonUrl } from '@/services/agent-client'

const ATTACHMENT_PREFIX = 'attachment://'

/** 从 attachment://path 中提取 UUID 存储文件名（最后一段） */
export function extractStoredFilename(attachmentSrc: string): string {
  const path = attachmentSrc.slice(ATTACHMENT_PREFIX.length)
  const parts = path.split('/')
  return parts[parts.length - 1] ?? 'file'
}

/** 判断字符串是否为 attachment:// 协议 */
export function isAttachmentUrl(raw: string | undefined): raw is string {
  return !!raw?.startsWith(ATTACHMENT_PREFIX)
}

/** 从 attachment://path 中提取相对路径（不含协议前缀） */
export function getAttachmentPath(attachmentSrc: string): string {
  return attachmentSrc.slice(ATTACHMENT_PREFIX.length)
}

export interface BuildAttachmentUrlOpts {
  /** 是否强制下载（加 ?download=1） */
  download?: boolean
}

/**
 * 将 attachment:// 链接转为可访问的 HTTP URL，携带展示/下载文件名。
 *
 * @param attachmentSrc 原始 attachment:// URL
 * @param displayName 展示/下载用的文件名（来自 Markdown 链接文本或上传时的原始名）
 * @param opts.download 为 true 时追加 ?download=1，强制 Content-Disposition: attachment
 * @returns 可访问的 HTTP URL；daemon 地址不可用或非 attachment 协议时返回原值
 */
export function buildAttachmentUrl(
  attachmentSrc: string,
  displayName: string,
  opts?: BuildAttachmentUrlOpts,
): string {
  if (!isAttachmentUrl(attachmentSrc)) return attachmentSrc
  const daemonUrl = getDaemonUrl()
  if (!daemonUrl) return attachmentSrc
  const path = getAttachmentPath(attachmentSrc)
  const nameParam = displayName ? `?name=${encodeURIComponent(displayName)}` : ''
  const downloadParam = opts?.download ? `${nameParam ? '&' : '?'}download=1` : ''
  return `http://${daemonUrl}/uploads/${path}${nameParam}${downloadParam}`
}

/**
 * resolveAttachmentSrc 的向后兼容简写 — 仅转换 attachment:// → HTTP URL，不带查询参数。
 *
 * 用于图片 src 等不需要文件名传参的场景。
 */
export function resolveAttachmentSrc(raw: string | undefined): string | undefined {
  if (!raw?.startsWith(ATTACHMENT_PREFIX)) return raw
  const daemonUrl = getDaemonUrl()
  if (!daemonUrl) return raw
  const path = getAttachmentPath(raw)
  return `http://${daemonUrl}/uploads/${path}`
}

/**
 * 链接文本无扩展名时，从存储 UUID 文件名中提取扩展名追加。
 *
 * 例如：链接文本 "点击下载" + attachment://20260715/uuid.pdf → "点击下载.pdf"
 * 链接文本已有扩展名（如 "报告.pdf"）则原样返回。
 */
export function withExtensionFallback(linkText: string, attachmentSrc: string): string {
  if (!linkText) return extractStoredFilename(attachmentSrc)
  if (/\.\w+$/.test(linkText)) return linkText
  const stored = extractStoredFilename(attachmentSrc)
  const ext = stored.split('.').pop()
  if (!ext || ext === stored) return linkText
  return `${linkText}.${ext}`
}
