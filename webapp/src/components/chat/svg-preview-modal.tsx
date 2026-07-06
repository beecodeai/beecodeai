/**
 * SvgPreviewModal — SVG 全屏预览
 *
 * 复用 ImagePreviewModal 的模式（Radix Dialog + react-zoom-pan-pinch）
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
        >
          <button
            type="button"
            onClick={onClose}
            className="absolute z-[60] w-10 h-10 rounded-full bg-black/10 backdrop-blur-md flex items-center justify-center text-foreground/60 hover:text-foreground"
            style={{
              top: 'calc(16px + var(--safe-area-top))',
              right: 'calc(16px + var(--safe-area-right))',
            }}
          >
            <X size={20} />
          </button>

          {svgContent && (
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
                    <div
                      className="max-w-full max-h-full [&>svg]:max-w-full [&>svg]:max-h-[90vh]"
                      // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG content from mermaid
                      dangerouslySetInnerHTML={{ __html: svgContent }}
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
