import * as PopoverPrimitive from '@radix-ui/react-popover'
import { Check, Minus, Plus } from 'lucide-react'
import { imageZoomPercent } from '@/utils/image-zoom'
import { MenuButton } from './preview-menu-button'

interface ZoomControlsProps {
  /** 当前缩放倍数（相对适配后的显示尺寸）。 */
  scale: number
  /** 最大缩放倍数（原图 1:1 或 4 倍下限）。 */
  maxScale: number
  /** 原图 1:1 对应的缩放倍数（原图宽 / 适配后的显示宽）。 */
  nativeScale: number
  onZoomIn: () => void
  onZoomOut: () => void
  onFit: () => void
  onActualSize: () => void
}

const EPSILON = 0.001

/**
 * 桌面端缩放控件：− 比例 +，点比例可回「适应窗口」或「实际大小（100%）」。
 *
 * 只在鼠标 / 触控板环境渲染（触摸设备用手势）。预览工具栏和标注页头共用，
 * 两处的缩放数学也共用 utils/image-zoom.ts。
 */
export function ZoomControls({
  scale,
  maxScale,
  nativeScale,
  onZoomIn,
  onZoomOut,
  onFit,
  onActualSize,
}: ZoomControlsProps) {
  const percent = imageZoomPercent(scale, nativeScale)
  const atFit = scale <= 1 + EPSILON
  // 小图适应窗口就是 100%：这时「实际大小」等于适应窗口，不再打勾（避免两项同时勾选）。
  const atActual = !atFit && Math.abs(percent - 100) <= 1
  const atMax = scale >= maxScale - EPSILON
  return (
    <div className="flex h-9 items-center rounded-full bg-slate-100 px-0.5">
      <button
        type="button"
        onClick={onZoomOut}
        disabled={atFit}
        aria-label="缩小"
        className="flex size-8 items-center justify-center rounded-full text-slate-700 transition-all hover:bg-white/80 active:scale-95 disabled:pointer-events-none disabled:opacity-30"
      >
        <Minus size={15} />
      </button>
      <PopoverPrimitive.Root>
        <PopoverPrimitive.Trigger asChild>
          <button
            type="button"
            aria-label="缩放比例"
            className="min-w-[3.25rem] rounded-full px-1 py-1.5 text-[13px] font-medium tabular-nums text-slate-700 transition-all hover:bg-white/80"
          >
            {percent}%
          </button>
        </PopoverPrimitive.Trigger>
        <PopoverPrimitive.Content
          align="center"
          sideOffset={8}
          className="z-[60] w-48 rounded-lg bg-white p-1.5 shadow-lg ring-1 ring-black/5"
        >
          <MenuButton onClick={onFit}>
            <span className="flex size-4 items-center justify-center">
              {atFit ? <Check size={15} /> : null}
            </span>
            <span>适应窗口</span>
          </MenuButton>
          <MenuButton onClick={onActualSize}>
            <span className="flex size-4 items-center justify-center">
              {atActual ? <Check size={15} /> : null}
            </span>
            <span>实际大小（100%）</span>
          </MenuButton>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Root>
      <button
        type="button"
        onClick={onZoomIn}
        disabled={atMax}
        aria-label="放大"
        className="flex size-8 items-center justify-center rounded-full text-slate-700 transition-all hover:bg-white/80 active:scale-95 disabled:pointer-events-none disabled:opacity-30"
      >
        <Plus size={15} />
      </button>
    </div>
  )
}
