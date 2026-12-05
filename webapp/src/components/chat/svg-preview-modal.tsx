/**
 * SvgPreviewModal — SVG 全屏预览
 *
 * 使用统一的全屏图片预览交互模式（Radix Dialog + react-zoom-pan-pinch）
 * 支持双指缩放、双击切换、拖拽平移
 *
 * 返回键与浏览器历史由 FullscreenSheet + usePreviewHistory 统一接管；
 * 不再自己 pushState / popstate。
 */
import { X } from 'lucide-react'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'
import { usePreviewHistory } from '@/components/attachment-preview/use-preview-history'
import { FullscreenSheet } from '@/components/ui/fullscreen-sheet'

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
  const closePreview = usePreviewHistory(svgContent === null ? 0 : 1, onClose)

  return (
    <FullscreenSheet
      open={svgContent !== null}
      onClose={closePreview}
      title="图表预览"
      header={null}
      contentWidth="full"
      className="bg-white"
      bodyClassName="overflow-hidden"
    >
      <button
        type="button"
        onClick={closePreview}
        aria-label="关闭"
        className="absolute z-[60] flex size-11 items-center justify-center rounded-full bg-black/10 text-foreground/60 backdrop-blur-md hover:text-foreground"
        style={{
          top: 'calc(8px + var(--safe-area-top))',
          left: 'calc(8px + var(--safe-area-left))',
        }}
      >
        <X size={20} />
      </button>

      {svgContent && <SvgPreviewContent svgContent={svgContent} onClose={closePreview} />}
    </FullscreenSheet>
  )
}
