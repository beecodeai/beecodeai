/**
 * Attachment Utils — 附件工具函数
 *
 * 提供：
 * - 文件类型图标映射
 * - 文件名截断
 * - 附件 Markdown 生成（图片/文件分流，文件名转义防注入）
 */

import { Archive, Code, File, FileText, Film, Music, Presentation, Table } from 'lucide-react'
import { sanitizeLinkText } from '@/utils/markdown-link-text'

export interface UploadedAttachment {
  /** Server 返回的 canonical Attachment contentRef */
  contentRef: string
  /** 原始文件名 */
  name: string
  /** 预览 URL（图片为 blob URL/base64，文件为空） */
  previewUrl: string
  /** 附件类型 */
  type: 'image' | 'file'
}

/** 根据文件扩展名返回对应的 lucide 图标组件 */
export function getFileIcon(name: string): typeof File {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''

  // 文档
  if (['pdf', 'doc', 'docx', 'md', 'txt', 'rtf'].includes(ext)) return FileText
  // 表格
  if (['xls', 'xlsx', 'ods', 'xlsb', 'xlsm', 'csv', 'tsv'].includes(ext)) return Table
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

/** 无名图片的兜底基础名：不要用「图片标注」，否则标注后会变成「图片标注-标注」。 */
const DEFAULT_ANNOTATED_BASE = '图片'

/**
 * 标注保存后的文件名。
 *
 * 标注图是上传的新附件，沿用原名会让新旧两张图同名，Agent 会当成同一张。
 * 第一次加 `-标注`；对已经带 `-标注` / `-标注N` 的名字递增成 `-标注2`、`-标注3`，
 * 不叠加后缀（`-标注-标注`），也不重新命名原图。
 */
export function annotatedFileName(sourceName: string): string {
  const base =
    (sourceName || DEFAULT_ANNOTATED_BASE).replace(/\.[^.]+$/, '') || DEFAULT_ANNOTATED_BASE
  const match = /^(.*)-标注(\d*)$/.exec(base)
  if (!match) return `${base}-标注.jpg`
  const root = match[1] || DEFAULT_ANNOTATED_BASE
  const version = match[2] ? Number(match[2]) : 1
  return `${root}-标注${version + 1}.jpg`
}

/**
 * 生成附件引用 Markdown
 * 图片：![name](mention://attachment/<id>)
 * 文件：[name](mention://attachment/<id>)
 */
export function getAttachmentMarkdown(attachments: UploadedAttachment[]): string {
  if (attachments.length === 0) return ''
  return attachments
    .map((att) => {
      const safeName = sanitizeLinkText(att.name)
      return att.type === 'image'
        ? `![${safeName}](${att.contentRef})`
        : `[${safeName}](${att.contentRef})`
    })
    .join('\n')
}

/** 生成临时凭证引用 Markdown：[`🔑 name`](mention://credential/<id>)。 */
export function getCredentialMarkdown(
  items: Array<{ credentialId: number; name: string }>,
): string {
  return items
    .map((item) => `[🔑 ${sanitizeLinkText(item.name)}](mention://credential/${item.credentialId})`)
    .join('\n')
}
