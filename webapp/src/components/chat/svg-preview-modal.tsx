/**
 * SvgPreviewModal — SVG 全屏预览
 *
 * 使用统一的全屏图片预览交互模式（Radix Dialog + react-zoom-pan-pinch）
 * 支持双指缩放、双击切换、拖拽平移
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

interface SvgPreviewModalProps {
  svgContent: string | null
  onClose: () => void
}

export function SvgPreviewContent({
  svgContent,
  onClose,
}: {
  svgContent: string
  onClose: () => void
}) {
  return (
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
          className="flex h-full w-full items-center justify-center"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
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
            <div
              className="max-h-full max-w-full [&>svg]:max-h-[90vh] [&>svg]:max-w-full"
              // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG content from mermaid
              dangerouslySetInnerHTML={{ __html: svgContent }}
            />
          </TransformComponent>
        </div>
      )}
    </TransformWrapper>
  )
}

export function SvgPreviewModal({ svgContent, onClose }: SvgPreviewModalProps) {
  const hasPushedState = useRef(false)

  // Android 返回按钮支持：打开时 pushState，监听 popstate 关闭
  useEffect(() => {
    if (!isCapacitor()) return
    if (!svgContent) return

    // 打开弹窗时，push 一个 history entry
    if (!hasPushedState.current) {
      window.history.pushState({ svgPreview: true }, '')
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
  }, [svgContent, onClose])

  // 清理 history entry：当弹窗关闭时，如果还有未清理的 pushState，弹出它
  useEffect(() => {
    if (!isCapacitor()) return
    if (svgContent) return

    // 弹窗已关闭，清理可能残留的 history entry
    if (hasPushedState.current) {
      hasPushedState.current = false
      window.history.back()
    }
  }, [svgContent])

  return (
    <DialogPrimitive.Root open={!!svgContent} onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-white" />
        <DialogPrimitive.Content
          className="fixed inset-0 z-50 flex items-center justify-center p-0 outline-none"
          onPointerDownOutside={(e) => e.preventDefault()}
          aria-describedby={undefined}
        >
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="absolute z-[60] flex size-11 items-center justify-center rounded-full bg-black/10 text-foreground/60 backdrop-blur-md hover:text-foreground"
            style={{
              top: 'calc(8px + var(--safe-area-top))',
              left: 'calc(8px + var(--safe-area-left))',
            }}
          >
            <X size={20} />
          </button>

          {svgContent && <SvgPreviewContent svgContent={svgContent} onClose={onClose} />}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
