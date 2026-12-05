import { useEffect, useMemo, useRef, useState } from 'react'
import { isKnownDecodableImage } from '@/components/tasks/annotatable-image.js'
import { getFileIcon, truncateName } from '@/components/tasks/attachment-utils.js'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Modal } from '@/components/ui/modal'
import { formatBytes } from '@/utils/format-bytes'

interface ImageUploadSheetProps {
  open: boolean
  files: File[]
  onCancel: () => void
  /** original=true 时按原文件上传；否则 >1MiB 的 JPEG/PNG 压缩。 */
  onUpload: (original: boolean) => void
}

/**
 * 上传前确认：默认压缩，可勾原图。
 *
 * 只在选中的图片里有 >1MiB 的 JPEG/PNG 时打开，所以不是每张图都多一步。
 * 「原图」行只放勾选，提示文案在右侧同一行；负责人确认的文案保留，320 宽实测放得下。
 * 底部只留全宽上传；桌面右上角 X，手机靠下滑 / 返回关闭。已经选好待上传的图片不能靠点遮罩丢掉。
 */
export function ImageUploadSheet({ open, files, onCancel, onUpload }: ImageUploadSheetProps) {
  const [original, setOriginal] = useState(false)
  const [previews, setPreviews] = useState<Array<{ file: File; url: string | null; id: number }>>(
    [],
  )
  const nextThumbIdRef = useRef(0)
  // 关闭时上层会立刻清空待传文件；这里留一份最后一次打开时的文件，
  // 收起动画期间内容不跟着变空，等抽屉完全退出后由 Modal 卸载内容。
  const lastFilesRef = useRef<File[]>([])
  if (open) lastFilesRef.current = files
  const shownFiles = open ? files : lastFilesRef.current

  useEffect(() => {
    if (!open) return
    setOriginal(false)
  }, [open])

  useEffect(() => {
    const next = shownFiles.map((file) => {
      const image = isKnownDecodableImage(file) && file.type.startsWith('image/')
      return {
        file,
        url: image ? URL.createObjectURL(file) : null,
        id: nextThumbIdRef.current++,
      }
    })
    setPreviews(next)
    return () => {
      for (const item of next) {
        if (item.url) URL.revokeObjectURL(item.url)
      }
    }
  }, [shownFiles])

  const totalBytes = useMemo(
    () => shownFiles.reduce((sum, file) => sum + file.size, 0),
    [shownFiles],
  )
  const allImages = shownFiles.every((file) => file.type.startsWith('image/'))
  const count = shownFiles.length
  const visible = previews.slice(0, 9)
  const extra = previews.length - visible.length

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
      variant="content"
      // 已经选好待上传的图片，点遮罩关闭会丢掉选择。
      maskClosable={false}
      title="上传图片"
      description={`已选 ${count} ${allImages ? '张' : '个'} · 共 ${formatBytes(totalBytes)}`}
      bodyClassName="px-0 py-0"
      footer={
        <Button size="lg" onClick={() => onUpload(original)}>
          上传
        </Button>
      }
    >
      <div className="flex gap-2 overflow-x-auto px-6 pt-4">
        {visible.map((item) => {
          const { file, url } = item
          return (
            <div
              key={item.id}
              className="flex size-16 shrink-0 flex-col items-center justify-center overflow-hidden rounded-xl border border-[#F0F0F0] bg-[#F8F8F8]"
            >
              {url ? (
                <img src={url} alt={file.name} className="size-full object-cover" />
              ) : (
                (() => {
                  const Icon = getFileIcon(file.name)
                  return (
                    <>
                      <Icon size={22} className="text-[#999]" />
                      <span className="w-full truncate px-1 text-center text-[9px] leading-tight text-[#666]">
                        {truncateName(file.name, 8)}
                      </span>
                    </>
                  )
                })()
              )}
            </div>
          )
        })}
        {extra > 0 && (
          <div className="flex size-16 shrink-0 items-center justify-center rounded-xl border border-[#F0F0F0] bg-[#F8F8F8] text-[13px] text-[#666]">
            +{extra}
          </div>
        )}
      </div>

      <div className="mt-3 flex items-center justify-between gap-3 border-t border-border px-6 py-3">
        <span className="flex shrink-0 items-center gap-2.5">
          <Checkbox
            aria-label="原图"
            checked={original}
            onCheckedChange={(value) => setOriginal(value === true)}
          />
          <span className="text-[15px] text-foreground">原图</span>
        </span>
        <span className="whitespace-nowrap text-right text-[12px] leading-5 text-muted-foreground">
          {original ? '将上传原图，图片较大时上传会更慢。' : '默认压缩后上传，更快、更省空间。'}
        </span>
      </div>
    </Modal>
  )
}
