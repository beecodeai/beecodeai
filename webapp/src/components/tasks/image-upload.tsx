/**
 * ImageUpload — 图片上传组件
 *
 * 功能：
 * - 点击按钮选择图片
 * - 显示图片预览
 * - 上传到 daemon
 * - 返回附件引用路径
 */

import { ImagePlus, X } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import { getClient } from '@/services/agent-client.js'

export interface UploadedImage {
  /** 附件引用路径，格式: {yyyymmdd}/{uuidv7}.{ext} */
  path: string
  /** 原始文件名 */
  name: string
  /** 预览 URL（blob URL） */
  previewUrl: string
}

interface ImageUploadProps {
  images: UploadedImage[]
  onImagesChange: (images: UploadedImage[]) => void
  disabled?: boolean
}

export function ImageUpload({ images, onImagesChange, disabled }: ImageUploadProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)

  const handleSelect = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files
      if (!files || files.length === 0) return

      const client = getClient()
      if (!client) {
        console.error('[ImageUpload] No SDK client')
        return
      }

      setUploading(true)
      const newImages: UploadedImage[] = []

      for (const file of Array.from(files)) {
        try {
          const result = await client.upload.uploadImage(file)
          newImages.push({
            path: result.path,
            name: file.name,
            previewUrl: URL.createObjectURL(file),
          })
        } catch (err) {
          console.error('[ImageUpload] Upload failed:', err)
        }
      }

      onImagesChange([...images, ...newImages])
      setUploading(false)

      // 清空 input
      if (inputRef.current) {
        inputRef.current.value = ''
      }
    },
    [images, onImagesChange],
  )

  const handleRemove = useCallback(
    (index: number) => {
      const newImages = [...images]
      const removed = newImages.splice(index, 1)[0]
      URL.revokeObjectURL(removed.previewUrl)
      onImagesChange(newImages)
    },
    [images, onImagesChange],
  )

  return (
    <div className="flex flex-wrap gap-2">
      {/* 已上传图片预览 */}
      {images.map((img, index) => (
        <div key={img.path} className="relative group">
          <img
            src={img.previewUrl}
            alt={img.name}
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
      ))}

      {/* 上传按钮 */}
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={disabled || uploading}
        className="w-16 h-16 border-2 border-dashed border-slate-300 rounded flex flex-col items-center justify-center text-slate-400 hover:border-slate-400 hover:text-slate-500 transition-colors disabled:opacity-50"
      >
        <ImagePlus className="w-5 h-5" />
        <span className="text-[10px] mt-0.5">{uploading ? '...' : '图片'}</span>
      </button>

      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={handleSelect}
        className="hidden"
        disabled={disabled || uploading}
      />
    </div>
  )
}

/**
 * 生成附件引用 Markdown
 */
export function getAttachmentMarkdown(images: UploadedImage[]): string {
  if (images.length === 0) return ''
  return images.map((img) => `![](attachment://${img.path})`).join('\n')
}
