/**
 * Slider — 基于 Radix UI 的滑块组件
 */

import * as SliderPrimitive from '@radix-ui/react-slider'
import { cn } from '@/lib/utils'

export type SliderProps = {
  value: number
  onValueChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  disabled?: boolean
  className?: string
  'aria-label'?: string
  'aria-valuetext'?: string
}

/** 单值滑块：轨道灰、已选段主色，焦点环用设计系统 ring（不用浏览器默认黑框）。 */
export function Slider({
  value,
  onValueChange,
  min = 0,
  max = 100,
  step = 1,
  disabled,
  className,
  ...aria
}: SliderProps) {
  return (
    <SliderPrimitive.Root
      className={cn(
        'relative flex w-full touch-none select-none items-center py-2.5',
        disabled && 'opacity-50',
        className,
      )}
      value={[value]}
      onValueChange={(next) => onValueChange(next[0] ?? min)}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
    >
      <SliderPrimitive.Track className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-muted">
        <SliderPrimitive.Range className="absolute h-full bg-primary" />
      </SliderPrimitive.Track>
      <SliderPrimitive.Thumb
        className="block h-6 w-6 rounded-full border-2 border-primary bg-background shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none"
        aria-label={aria['aria-label']}
        aria-valuetext={aria['aria-valuetext']}
      />
    </SliderPrimitive.Root>
  )
}
