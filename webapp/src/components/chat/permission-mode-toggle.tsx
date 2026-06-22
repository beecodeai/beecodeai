/**
 * PermissionModeToggle — 权限模式切换下拉菜单
 */

import { ChevronDown, Shield } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'

const PERMISSION_MODES = [
  { value: 'default', label: '默认' },
  { value: 'plan', label: '计划模式' },
  { value: 'auto', label: '自动' },
] as const

export interface PermissionModeToggleProps {
  currentMode?: string
  onModeChange: (mode: string) => void
}

export function PermissionModeToggle({ currentMode, onModeChange }: PermissionModeToggleProps) {
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  const activeMode = PERMISSION_MODES.find((m) => m.value === currentMode)
  const activeLabel = activeMode?.label ?? '默认'

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          'flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium transition-colors',
          currentMode && currentMode !== 'default'
            ? 'bg-amber-100 text-amber-700 hover:bg-amber-200'
            : 'bg-muted text-muted-foreground hover:bg-muted/80',
        )}
      >
        <Shield size={12} />
        <span>{activeLabel}</span>
        <ChevronDown
          size={12}
          className={cn('transition-transform duration-200', open && 'rotate-180')}
        />
      </button>

      {open && (
        <div className="absolute bottom-full left-0 mb-1 w-36 bg-background rounded-lg shadow-lg border border-border py-1 z-50">
          {PERMISSION_MODES.map((mode) => {
            const isSelected = mode.value === (currentMode ?? 'default')
            return (
              <button
                type="button"
                key={mode.value}
                onClick={() => {
                  onModeChange(mode.value)
                  setOpen(false)
                }}
                className={cn(
                  'w-full text-left px-3 py-2 text-xs transition-colors',
                  isSelected
                    ? 'bg-accent text-accent-foreground font-medium'
                    : 'hover:bg-muted text-foreground',
                )}
              >
                {mode.label}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
