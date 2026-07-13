/**
 * AttachmentUpload — 附件上传组件（图片 + 文件）
 *
 * 功能：
 * - 图片按钮：选择图片上传，显示缩略图预览
 * - 文件按钮：选择任意文件上传，显示文件名+类型图标预览
 * - 支持多种文件类型图标映射
 * - 返回附件引用路径
 */

import {
  Archive,
  Code,
  File,
  FileText,
  Film,
  ImagePlus,
  Music,
  Paperclip,
  Presentation,
  Table,
  X,
} from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { getClient } from '@/services/agent-client.js'

export interface UploadedAttachment {
  /** 附件引用路径，格式: {yyyymmdd}/{uuidv7}.{ext} */
  path: string
  /** 原始文件名 */
  name: string
  /** 预览 URL（图片为 blob URL，文件为空） */
  previewUrl: string
  /** 附件类型 */
  type: 'image' | 'file'
}

interface AttachmentUploadProps {
  attachments: UploadedAttachment[]
  onAttachmentsChange: (attachments: UploadedAttachment[]) => void
  disabled?: boolean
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

export function AttachmentUpload({
  attachments,
  onAttachmentsChange,
  disabled,
}: AttachmentUploadProps) {
  const imageInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)

  const handleUpload = useCallback(
    async (files: FileList | null) => {
      if (!files || files.length === 0) return

      const client = getClient()
      if (!client) {
        console.error('[AttachmentUpload] No SDK client')
        return
      }

      setUploading(true)
      const newAttachments: UploadedAttachment[] = []
      const existingPaths = new Set(attachments.map((a) => a.path))

      for (const file of Array.from(files)) {
        try {
          const result = await client.upload.upload(file)
          // 去重
          if (existingPaths.has(result.path)) continue
          existingPaths.add(result.path)

          const isImage = file.type.startsWith('image/')
          newAttachments.push({
            path: result.path,
            name: file.name,
            previewUrl: isImage ? URL.createObjectURL(file) : '',
            type: isImage ? 'image' : 'file',
          })
        } catch (err) {
          console.error('[AttachmentUpload] Upload failed:', err)
        }
      }

      if (newAttachments.length > 0) {
        onAttachmentsChange([...attachments, ...newAttachments])
      }
      setUploading(false)
    },
    [attachments, onAttachmentsChange],
  )

  const handleRemove = useCallback(
    (index: number) => {
      const newList = [...attachments]
      const removed = newList.splice(index, 1)[0]
      if (removed.previewUrl) {
        URL.revokeObjectURL(removed.previewUrl)
      }
      onAttachmentsChange(newList)
    },
    [attachments, onAttachmentsChange],
  )

  return (
    <div className="flex flex-wrap gap-2">
      {/* 附件预览 */}
      {attachments.map((att, index) =>
        att.type === 'image' ? (
          <div key={att.path} className="relative group">
            <img
              src={att.previewUrl}
              alt={att.name}
              className="w-16 h-16 object-cover rounded border border-slate-200"
            />
            <button
              type="button"
              onClick={() => handleRemove(index)}
              className="absolute -top-1 -right-1 w-5 h-5 bg-red-500 text-white rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
              disabled={disabled}
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        ) : (
          <div key={att.path} className="relative group">
            <div className="w-16 h-16 rounded-xl border border-[#F0F0F0] bg-[#F8F8F8] flex flex-col items-center justify-center gap-0.5 overflow-hidden">
              {(() => {
                const Icon = getFileIcon(att.name)
                return <Icon size={22} className="text-[#999]" />
              })()}
              <span className="text-[10px] text-[#666] leading-tight px-1 text-center truncate w-full">
                {truncateName(att.name)}
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleRemove(index)}
              className="absolute -top-1 -right-1 w-5 h-5 bg-red-500 text-white rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
              disabled={disabled}
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        ),
      )}

      {/* 图片上传按钮 */}
      <button
        type="button"
        onClick={() => imageInputRef.current?.click()}
        disabled={disabled || uploading}
        className="w-16 h-16 border-2 border-dashed border-slate-300 rounded flex flex-col items-center justify-center text-slate-400 hover:border-slate-400 hover:text-slate-500 transition-colors disabled:opacity-50"
        title="上传图片"
      >
        <ImagePlus className="w-5 h-5" />
        <span className="text-[10px] mt-0.5">{uploading ? '...' : '图片'}</span>
      </button>

      {/* 文件上传按钮 */}
      <button
        type="button"
        onClick={() => fileInputRef.current?.click()}
        disabled={disabled || uploading}
        className="w-16 h-16 border-2 border-dashed border-slate-300 rounded flex flex-col items-center justify-center text-slate-400 hover:border-slate-400 hover:text-slate-500 transition-colors disabled:opacity-50"
        title="上传文件"
      >
        <Paperclip className="w-5 h-5" />
        <span className="text-[10px] mt-0.5">{uploading ? '...' : '文件'}</span>
      </button>

      {/* 隐藏的图片选择器 */}
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => {
          handleUpload(e.target.files)
          if (imageInputRef.current) imageInputRef.current.value = ''
        }}
        className="hidden"
        disabled={disabled || uploading}
      />

      {/* 隐藏的文件选择器 */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={(e) => {
          handleUpload(e.target.files)
          if (fileInputRef.current) fileInputRef.current.value = ''
        }}
        className="hidden"
        disabled={disabled || uploading}
      />
    </div>
  )
}

/**
 * 生成附件引用 Markdown
 * 图片：![name](attachment://path)
 * 文件：[name](attachment://path)
 */
export function getAttachmentMarkdown(attachments: UploadedAttachment[]): string {
  if (attachments.length === 0) return ''
  return attachments
    .map((att) =>
      att.type === 'image'
        ? `![${att.name}](attachment://${att.path})`
        : `[${att.name}](attachment://${att.path})`,
    )
    .join('\n')
}
