import * as React from 'react'
import { cn } from '@/lib/utils'

export type SliderProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'>

/** 原生 range 的最小封装：保留键盘/读屏语义，只统一触控高度与强调色。 */
export const Slider = React.forwardRef<HTMLInputElement, SliderProps>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      type="range"
      className={cn('h-11 w-full cursor-pointer accent-primary', className)}
      {...props}
    />
  ),
)
Slider.displayName = 'Slider'
