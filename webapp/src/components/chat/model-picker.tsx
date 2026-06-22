/**
 * ModelPicker — 模型切换底部弹窗选择器
 */

import { ChevronDown, Cpu, Loader2, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { cn } from '@/lib/utils'

export interface ModelPickerProps {
  currentModel?: string
  onModelChange: (model: string) => void
  fetchModels: () => Promise<{ value: string; displayName: string }[]>
}

export function ModelPicker({ currentModel, onModelChange, fetchModels }: ModelPickerProps) {
  const [open, setOpen] = useState(false)
  const [models, setModels] = useState<{ value: string; displayName: string }[]>([])
  const [loading, setLoading] = useState(false)

  const handleOpen = useCallback(() => {
    setOpen(true)
    setLoading(true)
    fetchModels()
      .then((result) => setModels(result))
      .catch(() => setModels([]))
      .finally(() => setLoading(false))
  }, [fetchModels])

  const handleClose = useCallback(() => setOpen(false), [])

  const handleSelect = useCallback(
    (model: { value: string; displayName: string }) => {
      onModelChange(model.value)
      setOpen(false)
    },
    [onModelChange],
  )

  useEffect(() => {
    if (open) {
      document.body.style.overflow = 'hidden'
    } else {
      document.body.style.overflow = ''
    }
    return () => {
      document.body.style.overflow = ''
    }
  }, [open])

  const displayLabel = currentModel
    ? currentModel.length > 12
      ? `${currentModel.slice(0, 12)}...`
      : currentModel
    : '选择模型'

  return (
    <>
      <button
        type="button"
        onClick={handleOpen}
        className="flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium bg-muted hover:bg-muted/80 text-muted-foreground transition-colors"
      >
        <Cpu size={12} />
        <span>{displayLabel}</span>
        <ChevronDown size={12} />
      </button>

      <div
        className={cn(
          'fixed inset-0 z-50 transition-colors duration-300',
          open ? 'visible bg-black/40' : 'invisible bg-black/0',
        )}
        onClick={handleClose}
      >
        <div
          className={cn(
            'absolute bottom-0 left-0 right-0 bg-background rounded-t-2xl transition-transform duration-300 max-h-[70vh] flex flex-col',
            open ? 'translate-y-0' : 'translate-y-full',
          )}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between px-4 py-3 border-b border-border shrink-0">
            <h3 className="text-base font-semibold text-foreground">选择模型</h3>
            <button
              type="button"
              onClick={handleClose}
              className="p-1 rounded-full hover:bg-muted active:bg-muted/80 transition-colors"
            >
              <X size={20} className="text-muted-foreground" />
            </button>
          </div>

          <div className="overflow-auto flex-1">
            {loading ? (
              <div className="flex items-center justify-center py-12 text-muted-foreground text-sm">
                <Loader2 size={18} className="animate-spin mr-2" />
                加载中...
              </div>
            ) : models.length === 0 ? (
              <div className="px-4 py-8 text-center text-muted-foreground text-sm">
                没有可用模型
              </div>
            ) : (
              models.map((model) => {
                const isSelected = model.value === currentModel
                return (
                  <button
                    type="button"
                    key={model.value}
                    onClick={() => handleSelect(model)}
                    className={cn(
                      'w-full text-left px-4 py-3 border-b border-border transition-colors',
                      isSelected
                        ? 'bg-accent text-accent-foreground'
                        : 'hover:bg-muted/50 active:bg-muted',
                    )}
                  >
                    <div className="text-sm font-medium">{model.displayName}</div>
                    <div className="text-xs text-muted-foreground mt-0.5">{model.value}</div>
                  </button>
                )
              })
            )}
          </div>
        </div>
      </div>
    </>
  )
}
