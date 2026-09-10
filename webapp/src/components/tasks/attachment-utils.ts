/**
 * Attachment Utils — 附件工具函数
 *
 * 提供：
 * - 文件类型图标映射
 * - 文件名截断
 * - 附件 Markdown 生成（图片/文件分流，文件名转义防注入）
 */

import { Archive, Code, File, FileText, Film, Music, Presentation, Table } from 'lucide-react'

export interface UploadedAttachment {
  /** Server 返回的 canonical Attachment contentRef */
  contentRef: string
  /** 原始文件名 */
  name: string
  /** 预览 URL（图片为 blob URL/base64，文件为空） */
  previewUrl: string
  /** 附件类型 */
  type: 'image' | 'file'
  isTemporaryCredential?: boolean
}

/** 根据文件扩展名返回对应的 lucide 图标组件 */
export function getFileIcon(name: string): typeof File {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''

  // 文档
  if (['pdf', 'doc', 'docx', 'md', 'txt', 'rtf'].includes(ext)) return FileText
  // 表格
  if (['xls', 'xlsx', 'csv', 'tsv'].includes(ext)) return Table
  // 幻灯片
  if (['ppt', 'pptx', 'odp'].includes(ext)) return Presentation
  // 压缩包
  if (['zip', 'tar', 'gz', 'rar', '7z', 'bz2', 'xz'].includes(ext)) return Archive
  // 视频
  if (['mp4', 'mov', 'avi', 'mkv', 'webm', 'flv'].includes(ext)) return Film
  // 音频
  if (['mp3', 'wav', 'flac', 'ogg', 'aac', 'm4a'].includes(ext)) return Music
  // 代码/文本
  if (
    [
      'html',
      'htm',
      'css',
      'js',
      'ts',
      'tsx',
      'jsx',
      'py',
      'json',
      'yaml',
      'yml',
      'xml',
      'toml',
    ].includes(ext)
  )
    return Code

  return File
}

/** 截断文件名，保留前 N 字符 + 扩展名 */
export function truncateName(name: string, maxLen = 6): string {
  const dot = name.lastIndexOf('.')
  if (dot === -1) {
    return name.length > maxLen ? `${name.slice(0, maxLen)}…` : name
  }
  const base = name.slice(0, dot)
  const ext = name.slice(dot)
  const maxBase = maxLen - ext.length
  if (maxBase <= 0) return name.length > maxLen ? `${name.slice(0, maxLen)}…` : name
  if (base.length > maxBase) return `${base.slice(0, maxBase)}…${ext}`
  return name
}

/**
 * 清理 Markdown 链接文本
 *
 * Markdown 是 ASCII 格式——只有 ASCII 字符可能影响解析。
 * 非 ASCII（CJK / emoji / 全部 Unicode）天然安全，全部保留。
 * 仅移除 ASCII 中可能破坏 markdown 语法的字符。
 */
export function sanitizeLinkText(name: string): string {
  // 保留：非 ASCII 全留 + ASCII 字母数字 . ( ) 空格 -
  // 移除：其余 ASCII 符号（markdown 危险 + 无意义符号）+ 控制字符
  return name.replace(/[^\P{ASCII}a-zA-Z0-9.() -]/gu, '')
}

/**
 * 生成附件引用 Markdown
 * 图片：![name](mention://attachment/<id>)
 * 文件：[name](mention://attachment/<id>)
 * 文件名中的特殊字符会被移除，防止 markdown 注入和链接破坏
 */
export function getAttachmentMarkdown(attachments: UploadedAttachment[]): string {
  if (attachments.length === 0) return ''
  return attachments
    .map((att) => {
      const safeName = sanitizeLinkText(
        att.isTemporaryCredential ? `🎫 ${att.name.replace(/^🎫\s*/, '')}` : att.name,
      )
      return att.type === 'image' && !att.isTemporaryCredential
        ? `![${safeName}](${att.contentRef})`
        : `[${safeName}](${att.contentRef})`
    })
    .join('\n')
}
