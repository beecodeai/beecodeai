/**
 * SvgPreviewModal — SVG 全屏预览
 *
 * 复用 ImagePreviewModal 的模式（Radix Dialog + react-zoom-pan-pinch）
 * 支持双指缩放、双击切换、拖拽平移
 */
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'

interface SvgPreviewModalProps {
  svgContent: string | null
  onClose: () => void
}

export function SvgPreviewModal({ svgContent, onClose }: SvgPreviewModalProps) {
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
            className="absolute top-4 right-4 z-[60] w-10 h-10 rounded-full bg-black/10 backdrop-blur-md flex items-center justify-center text-foreground/60 hover:text-foreground"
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
