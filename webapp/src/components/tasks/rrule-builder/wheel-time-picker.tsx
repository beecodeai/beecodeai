/**
 * WheelTimePicker — iOS 风格滚轮时间选择器（循环滚动）
 *
 * 两个滚轮（小时 / 分钟），中间高亮带。滚动循环：
 * items 复制 12 份，初始位置落在中央第 6 份；滚动停止 150ms 后
 * 若偏离中央区域，静默跳回中央区对应位置（视觉上无跳动）。
 */

import { useEffect, useMemo, useRef } from 'react'
import type { LocalTime } from '@/lib/rrule-draft'
import { cn } from '@/lib/utils'

const ITEM_HEIGHT = 40
// 复制多少份用于「伪循环」。够大让用户几乎滚不到边界。
const VIRTUAL_LOOPS = 12
const MID_LOOP = Math.floor(VIRTUAL_LOOPS / 2)

interface WheelTimePickerProps {
  value: LocalTime
  onChange: (t: LocalTime) => void
}

export function WheelTimePicker({ value, onChange }: WheelTimePickerProps) {
  return (
    <div className="relative bg-muted/40 rounded-2xl py-2">
      {/* 中间高亮带 */}
      <div
        className="absolute left-3 right-3 top-1/2 -translate-y-1/2 bg-background rounded-xl border border-primary/30 shadow-sm pointer-events-none"
        style={{ height: ITEM_HEIGHT }}
      />

      <div className="relative flex items-stretch justify-center">
        <Wheel
          items={Array.from({ length: 24 }, (_, i) => i)}
          value={value.hour}
          onChange={(h) => onChange({ ...value, hour: h })}
        />

        {/* 中间冒号 */}
        <div
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-[22px] font-bold text-foreground z-10 pointer-events-none"
          style={{ height: ITEM_HEIGHT, lineHeight: `${ITEM_HEIGHT}px` }}
        >
          :
        </div>

        <Wheel
          items={Array.from({ length: 60 }, (_, i) => i)}
          value={value.minute}
          onChange={(m) => onChange({ ...value, minute: m })}
        />
      </div>
    </div>
  )
}

function Wheel({
  items,
  value,
  onChange,
}: {
  items: number[]
  value: number
  onChange: (v: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const lastValueRef = useRef<number>(value)
  const scrollEndTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const originalLen = items.length
  const extendedItems = useMemo(
    () =>
      Array.from({ length: originalLen * VIRTUAL_LOOPS }, (_, i) => ({
        id: `slot-${i}`,
        n: items[i % originalLen],
      })),
    [items, originalLen],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only（value 变化由下面的 effect 处理）
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const baseIdx = items.indexOf(value)
    if (baseIdx < 0) return
    el.scrollTop = (MID_LOOP * originalLen + baseIdx) * ITEM_HEIGHT
  }, [])

  // 外部 value 变化时（非本组件触发），平滑滚到最近的对应位置
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (lastValueRef.current === value) return

    const baseIdx = items.indexOf(value)
    if (baseIdx < 0) return

    const currentIdx = Math.round(el.scrollTop / ITEM_HEIGHT)
    const currentLoop = Math.floor(currentIdx / originalLen)
    let newIdx = currentLoop * originalLen + baseIdx
    // 边界保护：避免跳到最外圈
    if (newIdx < originalLen) newIdx += originalLen
    if (newIdx >= extendedItems.length - originalLen) newIdx -= originalLen

    el.scrollTo({ top: newIdx * ITEM_HEIGHT, behavior: 'smooth' })
    lastValueRef.current = value
  }, [value, items, extendedItems, originalLen])

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    const idx = Math.round(el.scrollTop / ITEM_HEIGHT)
    const v = extendedItems[idx]?.n
    if (v !== undefined && v !== lastValueRef.current) {
      lastValueRef.current = v
      onChange(v)
    }

    // 滚动停止后，若偏离中央区域，静默跳回中央循环区
    if (scrollEndTimer.current) clearTimeout(scrollEndTimer.current)
    scrollEndTimer.current = setTimeout(() => {
      const el2 = ref.current
      if (!el2) return
      const currentIdx = Math.round(el2.scrollTop / ITEM_HEIGHT)
      const base = currentIdx % originalLen
      const newIdx = MID_LOOP * originalLen + base
      if (newIdx === currentIdx) return
      el2.scrollTop = newIdx * ITEM_HEIGHT
    }, 150)
  }

  return (
    <div
      ref={ref}
      onScroll={handleScroll}
      className={cn('flex-1 h-[200px] overflow-y-auto rrule-wheel')}
      style={{
        scrollSnapType: 'y mandatory',
        WebkitOverflowScrolling: 'touch',
      }}
    >
      <div style={{ height: `${ITEM_HEIGHT * 2}px` }} />
      {extendedItems.map((item) => (
        <div
          key={item.id}
          className="flex items-center justify-center text-[20px] font-semibold text-foreground tabular-nums"
          style={{ height: ITEM_HEIGHT, scrollSnapAlign: 'center' }}
        >
          {String(item.n).padStart(2, '0')}
        </div>
      ))}
      <div style={{ height: `${ITEM_HEIGHT * 2}px` }} />
    </div>
  )
}
