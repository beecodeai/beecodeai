import { useEffect, useMemo, useRef, useState } from 'react'
import { isKnownDecodableImage } from '@/components/tasks/annotatable-image.js'
import { getFileIcon, truncateName } from '@/components/tasks/attachment-utils.js'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'

interface ImageUploadSheetProps {
  open: boolean
  files: File[]
  onCancel: () => void
  /** original=true 时按原文件上传；否则 >256KB 的 JPEG/PNG 压缩。 */
  onUpload: (original: boolean) => void
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 上传前确认：默认压缩，可勾原图。
 *
 * 只在选中的图片里有 >256KB 的 JPEG/PNG 时打开，所以不是每张图都多一步。
 * 「原图」行只放勾选，提示文案在右侧同一行；负责人确认的文案保留，320 宽实测放得下。
 * 底部只留全宽上传，取消走下滑 / 遮罩 / 返回 / Esc（Drawer 自带）。
 */
export function ImageUploadSheet({ open, files, onCancel, onUpload }: ImageUploadSheetProps) {
  const [original, setOriginal] = useState(false)
  const [previews, setPreviews] = useState<Array<{ file: File; url: string | null; id: number }>>(
    [],
  )
  const nextThumbIdRef = useRef(0)

  useEffect(() => {
    if (!open) return
    setOriginal(false)
  }, [open])

  useEffect(() => {
    if (!open) {
      setPreviews([])
      return
    }
    const next = files.map((file) => {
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
  }, [files, open])

  const totalBytes = useMemo(() => files.reduce((sum, file) => sum + file.size, 0), [files])
  const allImages = files.every((file) => file.type.startsWith('image/'))
  const count = files.length
  const visible = previews.slice(0, 9)
  const extra = previews.length - visible.length

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
    >
      <DrawerContent>
        <DrawerHeader className="pb-1 text-center sm:text-center">
          <DrawerTitle className="text-[17px]">上传图片</DrawerTitle>
          <DrawerDescription className="mt-1 text-[13px]">
            已选 {count} {allImages ? '张' : '个'} · 共 {formatSize(totalBytes)}
          </DrawerDescription>
        </DrawerHeader>

        <div className="flex gap-2 overflow-x-auto px-4 py-3">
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

        <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3">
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

        <DrawerFooter className="pt-1">
          <Button className="h-11 w-full" onClick={() => onUpload(original)}>
            上传
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
