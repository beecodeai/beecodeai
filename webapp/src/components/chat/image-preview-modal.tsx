/**
 * ImagePreviewModal — 全屏图片预览 + 缩放
 *
 * 基于 Radix Dialog + react-zoom-pan-pinch
 * 支持：双指缩放、双击放大、拖拽平移、关闭按钮
 *
 * Android 返回按钮支持：
 * - 打开时 pushState 添加 history entry
 * - 监听 popstate 事件关闭弹窗
 */
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'
import { isCapacitor } from '@/utils/platform'

interface ImagePreviewModalProps {
  url: string | null
  onClose: () => void
}

export function ImagePreviewModal({ url, onClose }: ImagePreviewModalProps) {
  const hasPushedState = useRef(false)

  // Android 返回按钮支持：打开时 pushState，监听 popstate 关闭
  useEffect(() => {
    if (!isCapacitor()) return
    if (!url) return

    // 打开弹窗时，push 一个 history entry
    if (!hasPushedState.current) {
      window.history.pushState({ imagePreview: true }, '')
      hasPushedState.current = true
    }

    const handlePopState = () => {
      // 用户点击返回时，关闭弹窗
      if (hasPushedState.current) {
        hasPushedState.current = false
        onClose()
      }
    }

    window.addEventListener('popstate', handlePopState)

    return () => {
      window.removeEventListener('popstate', handlePopState)
    }
  }, [url, onClose])

  // 清理 history entry：当弹窗关闭时，如果还有未清理的 pushState，弹出它
  useEffect(() => {
    if (!isCapacitor()) return
    if (url) return

    // 弹窗已关闭，清理可能残留的 history entry
    if (hasPushedState.current) {
      hasPushedState.current = false
      window.history.back()
    }
  }, [url])

  return (
    <DialogPrimitive.Root open={!!url} onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        {/* Black overlay */}
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/95 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />

        {/* Fullscreen content — 不用 shadcn DialogContent，避免定位冲突 */}
        <DialogPrimitive.Content
          className="fixed inset-0 z-50 flex items-center justify-center p-0 outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
          onPointerDownOutside={(e) => e.preventDefault()}
        >
          {/* Close button — dark pill, always visible against any image */}
          <button
            type="button"
            onClick={onClose}
            className="absolute z-[60] w-10 h-10 rounded-full bg-black/70 backdrop-blur-md flex items-center justify-center text-white hover:bg-black/85 active:scale-95 transition-all shadow-lg ring-1 ring-white/10"
            style={{
              top: 'calc(16px + var(--safe-area-top))',
              right: 'calc(16px + var(--safe-area-right))',
            }}
          >
            <X size={20} />
          </button>

          {/* Zoomable image */}
          {url && (
            <TransformWrapper
              initialScale={1}
              minScale={0.5}
              maxScale={4}
              doubleClick={{ mode: 'toggle' }}
              pinch={{ step: 5 }}
              wheel={{ step: 0.1 }}
            >
              {({ resetTransform }) => (
                <div
                  className="w-full h-full flex items-center justify-center"
                  onClick={(e) => {
                    if (e.target === e.currentTarget) {
                      resetTransform()
                      onClose()
                    }
                  }}
                >
                  <TransformComponent
                    wrapperStyle={{ width: '100%', height: '100%' }}
                    contentStyle={{
                      width: '100%',
                      height: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <img
                      src={url}
                      alt="预览"
                      className="max-w-full max-h-full object-contain select-none"
                      draggable={false}
                    />
                  </TransformComponent>
                </div>
              )}
            </TransformWrapper>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
