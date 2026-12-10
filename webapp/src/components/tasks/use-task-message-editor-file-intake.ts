/**
 * 编辑器收文件的入口：选图片 / 选文件 / 粘贴 / 拖放。
 *
 * 按大小分流：≤10 MiB 走内联上传（其中 >1 MiB 的 JPEG/PNG 先弹压缩确认，
 * 确认前不插节点）；>10 MiB 交给大文件确认抽屉。同一次选择里先弹压缩确认时，
 * 大文件等这个抽屉关掉再确认，避免两层抽屉叠着。
 */
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  useCallback,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'
import { ATTACHMENT_UPLOAD_MAX_BYTES } from '@/lib/sdk/modules/attachment.js'
import { isImageFile } from './annotatable-image.js'
import {
  IMAGE_COMPRESS_THRESHOLD_BYTES,
  isCompressibleImage,
  shouldCompressImage,
} from './image-compress.js'

export interface TaskMessageEditorFileIntakeOptions {
  taskId?: number
  disabled: boolean
  /** 内联附件上传（含大小检查与提示） */
  uploadInline: (
    files: File[],
    options?: { original?: boolean; displayName?: string },
  ) => Promise<string[]>
  /** >10 MiB 的文件进「上传大文件」确认抽屉 */
  onLargeFiles: (files: File[]) => void
}

export function useTaskMessageEditorFileIntake({
  taskId,
  disabled,
  uploadInline,
  onLargeFiles,
}: TaskMessageEditorFileIntakeOptions) {
  const imageInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // 选中的图片里有 >1MiB 的 JPEG/PNG 时，先弹 sheet；确认前不插入、不上传
  const [pendingUpload, setPendingUpload] = useState<File[] | null>(null)
  const sheetSubmittingRef = useRef(false)
  /** 同一次选择里小图先弹压缩确认时，大文件等这个抽屉关掉再确认，避免两层抽屉叠着 */
  const deferredLargeFilesRef = useRef<File[]>([])

  const pickImage = useCallback(() => {
    imageInputRef.current?.click()
  }, [])

  const pickFile = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  // ── Drag state ──
  const [isDragging, setIsDragging] = useState(false)
  const dragCounterRef = useRef(0)

  /** 小图压缩确认关掉后，再把同一批里的大文件交给「上传大文件」确认抽屉。 */
  const openDeferredLargeFiles = useCallback(() => {
    const deferred = deferredLargeFilesRef.current
    deferredLargeFilesRef.current = []
    if (deferred.length > 0) onLargeFiles(deferred)
  }, [onLargeFiles])

  const addFiles = useCallback(
    async (files: File[]) => {
      // 没有 taskId 时无法 start（Server 需要任务才能确定执行者电脑），保持原有上限拒绝。
      if (!taskId) {
        await uploadInline(files, { original: false })
        return
      }
      // >10 MiB 一律走大文件，不压缩；小文件仍走原来的内联上传 / 压缩确认。
      const smallFiles = files.filter((file) => file.size <= ATTACHMENT_UPLOAD_MAX_BYTES)
      const largeFiles = files.filter((file) => file.size > ATTACHMENT_UPLOAD_MAX_BYTES)

      if (smallFiles.length > 0) {
        // 格式本身压不了（GIF/WebP/SVG/HEIC/TIFF/PSD 等）且 >1MiB：只提示一次，仍传原图。
        if (
          smallFiles.some(
            (file) =>
              file.size > IMAGE_COMPRESS_THRESHOLD_BYTES &&
              isImageFile(file) &&
              !isCompressibleImage(file),
          )
        ) {
          toast.info('此格式暂不支持压缩，已上传原图')
        }
        // 选中的图里有 >1MiB 的 JPEG/PNG：先让用户确认压缩 / 原图，确认前不插节点。
        if (smallFiles.some(shouldCompressImage)) {
          sheetSubmittingRef.current = false
          setPendingUpload(smallFiles)
          deferredLargeFilesRef.current = largeFiles
          return
        }
        await uploadInline(smallFiles, { original: false })
      }

      if (largeFiles.length > 0) onLargeFiles(largeFiles)
    },
    [onLargeFiles, taskId, uploadInline],
  )

  const cancelPendingUpload = useCallback(() => {
    sheetSubmittingRef.current = false
    setPendingUpload(null)
    openDeferredLargeFiles()
  }, [openDeferredLargeFiles])

  const confirmPendingUpload = useCallback(
    (original: boolean) => {
      if (sheetSubmittingRef.current) return
      sheetSubmittingRef.current = true
      const files = pendingUpload
      setPendingUpload(null)
      openDeferredLargeFiles()
      if (files) void uploadInline(files, { original })
    },
    [openDeferredLargeFiles, pendingUpload, uploadInline],
  )

  const handleImageChange = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files
      if (disabled || !files || files.length === 0) return

      try {
        await addFiles(Array.from(files))
      } finally {
        if (imageInputRef.current) {
          imageInputRef.current.value = ''
        }
      }
    },
    [addFiles, disabled],
  )

  const handleFileChange = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files
      if (disabled || !files || files.length === 0) return

      try {
        await addFiles(Array.from(files))
      } finally {
        if (fileInputRef.current) {
          fileInputRef.current.value = ''
        }
      }
    },
    [addFiles, disabled],
  )

  // ── Paste ──

  const handlePaste = useCallback(
    async (e: ClipboardEvent) => {
      if (disabled) return

      const items = e.clipboardData?.items
      if (!items) return

      const imageFiles: File[] = []
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) imageFiles.push(file)
        }
      }

      if (imageFiles.length === 0) return

      e.preventDefault()
      await addFiles(imageFiles)
    },
    [addFiles, disabled],
  )

  // ── Drag & Drop ──

  const handleDragOver = useCallback((e: DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
  }, [])

  const handleDragEnter = useCallback(
    (e: DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      dragCounterRef.current++
      if (!disabled && e.dataTransfer?.types.includes('Files')) {
        setIsDragging(true)
      }
    },
    [disabled],
  )

  const handleDragLeave = useCallback((e: DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    dragCounterRef.current--
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0
      setIsDragging(false)
    }
  }, [])

  const handleDrop = useCallback(
    async (e: DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setIsDragging(false)
      dragCounterRef.current = 0

      if (disabled) return

      const files = e.dataTransfer?.files
      if (!files || files.length === 0) return

      await addFiles(Array.from(files))
    },
    [addFiles, disabled],
  )

  return {
    imageInputRef,
    fileInputRef,
    pickImage,
    pickFile,
    pendingUpload,
    isDragging,
    cancelPendingUpload,
    confirmPendingUpload,
    handleImageChange,
    handleFileChange,
    handlePaste,
    handleDragOver,
    handleDragEnter,
    handleDragLeave,
    handleDrop,
  }
}
