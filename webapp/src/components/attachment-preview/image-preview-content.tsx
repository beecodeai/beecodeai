import { X } from 'lucide-react'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'

interface ImagePreviewContentProps {
  url: string
  alt?: string
  onClose: () => void
}

export function ImagePreviewContent({ url, alt = '预览', onClose }: ImagePreviewContentProps) {
  return (
    <div className="relative flex h-full min-h-0 w-full items-center justify-center bg-black/95">
      <button
        type="button"
        onClick={onClose}
        className="absolute z-10 flex size-10 items-center justify-center rounded-full bg-black/70 text-white shadow-lg ring-1 ring-white/10 transition-all hover:bg-black/85 active:scale-95"
        aria-label="关闭预览"
        style={{
          top: 'calc(16px + var(--preview-safe-top, 0px))',
          right: 'calc(16px + var(--preview-safe-right, 0px))',
        }}
      >
        <X size={20} />
      </button>
      <TransformWrapper
        key={url}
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
              <img
                src={url}
                alt={alt}
                className="max-h-full max-w-full select-none object-contain"
                draggable={false}
              />
            </TransformComponent>
          </div>
        )}
      </TransformWrapper>
    </div>
  )
}
